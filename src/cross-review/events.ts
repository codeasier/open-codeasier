const HANDOFF_MS = 250;
const CHECK_STATUS =
  "Check cross_review_status once for finalization or a timeout decision.";

function handoff() {
  let settle!: (ready: boolean) => void;
  const result = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  return { result, settle, ready: false };
}

type Watch = {
  handoff?: ReturnType<typeof handoff>;
  owner: string;
  children: Set<string>;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  advance: (signal: AbortSignal) => Promise<number | undefined>;
  busy: boolean;
  dirty: boolean;
};

// The manifest remains authoritative. Events only invalidate a run; never
// trust event payloads as reviewer output or as a timeout decision.
export class ReviewEvents {
  private watches = new Map<string, Watch>();
  private closed = false;

  constructor(
    private notify: (owner: string, text: string) => Promise<unknown>,
  ) {}

  get available() {
    return !this.closed;
  }

  watch(
    id: string,
    owner: string,
    children: string[],
    advance: Watch["advance"],
  ) {
    if (this.closed) return false;
    this.stop(id);
    const watch: Watch = {
      owner,
      children: new Set(children),
      controller: new AbortController(),
      advance,
      busy: false,
      dirty: false,
    };
    this.watches.set(id, watch);
    // Catch completions that raced registration, including after a restart.
    this.schedule(id, watch, 0);
    return true;
  }

  private schedule(id: string, watch: Watch, delay: number) {
    clearTimeout(watch.timer);
    watch.timer = setTimeout(() => void this.run(id, watch), delay);
    watch.timer.unref?.();
  }

  private async run(id: string, watch: Watch) {
    const { signal } = watch.controller;
    if (signal.aborted) return;
    watch.busy = true;
    let delay;
    let reason = CHECK_STATUS;
    try {
      delay = await watch.advance(signal);
    } catch {
      reason =
        "Background reconciliation failed. Resume with cross_review_status.";
    }
    if (signal.aborted) return;
    watch.busy = false;
    if (delay !== undefined) {
      if (!watch.dirty) {
        watch.handoff?.settle(false);
        delete watch.handoff;
      }
      this.schedule(id, watch, watch.dirty ? 0 : delay);
      watch.dirty = false;
      return;
    }
    if (watch.handoff && reason === CHECK_STATUS) {
      // Allow a native parent request to carry the notice. Never assume that
      // a child completion actually caused a parent request.
      watch.handoff.ready = true;
      watch.timer = setTimeout(() => {
        this.stop(id);
        void this.send(id, watch, reason);
      }, HANDOFF_MS);
      watch.timer.unref?.();
      watch.handoff.settle(true);
      return;
    }
    this.stop(id);
    await this.send(id, watch, reason);
  }

  private async send(id: string, watch: Watch, reason: string) {
    try {
      await this.notify(watch.owner, `Cross-review run ${id}: ${reason}`);
    } catch {
      console.warn(
        `Cross-review ${id}: parent notification failed; resume with cross_review_status`,
      );
    }
  }

  async attach(owner: string, child: string, append: (text: string) => void) {
    for (const [id, watch] of this.watches) {
      const pending = watch.handoff;
      if (!pending || watch.owner !== owner || !watch.children.has(child))
        continue;
      // Do not block a model request on slow storage or a busy run lock.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), HANDOFF_MS);
      });
      const ready = await Promise.race([pending.result, timeout]);
      clearTimeout(timer);
      if (ready && this.watches.get(id) === watch) {
        append(`Cross-review run ${id}: ${CHECK_STATUS}`);
        this.stop(id);
      }
      return;
    }
  }

  changed(
    sessionID: string,
    kind: "deleted" | "terminal" | "activity" = "activity",
  ) {
    for (const [id, watch] of this.watches) {
      if (kind === "deleted" && watch.owner === sessionID) this.stop(id);
      else if (!watch.handoff?.ready && watch.children.has(sessionID)) {
        if (kind === "terminal") watch.handoff ??= handoff();
        if (watch.busy) watch.dirty = true;
        else this.schedule(id, watch, 0);
      }
    }
  }

  stop(id: string) {
    const watch = this.watches.get(id);
    if (!watch) return;
    this.watches.delete(id);
    watch.handoff?.settle(false);
    clearTimeout(watch.timer);
    watch.controller.abort();
  }

  close(disconnected = false) {
    this.closed = true;
    for (const [id, watch] of this.watches) {
      this.stop(id);
      if (disconnected)
        void this.send(
          id,
          watch,
          "Event stream closed. Resume polling with cross_review_status.",
        );
    }
  }
}
