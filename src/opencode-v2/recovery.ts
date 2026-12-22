import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type {
  CrossReviewRun,
  FileCrossReviewRunStore,
  ReviewerRun,
} from "../cross-review/run-store.js";
import { hasChildReviewPermissions } from "./policy.js";
import type { V2Host } from "./host.js";
import type { V1Activity } from "./client.js";
import { hasCompactedHistory } from "./messages.js";

export type RestoreRun = (
  run: CrossReviewRun,
  signal: AbortSignal,
) => Promise<void>;

export function createRecovery(
  host: V2Host,
  activity: Map<string, V1Activity>,
) {
  // Different profiles can share both the OpenCode DB and the manifest root.
  const identity = {
    scope: JSON.stringify([
      process.env.OPENCODE_CONFIG_DIR,
      process.env.XDG_STATE_HOME,
      process.env.OPENCODE_DB,
    ]),
    instance: randomUUID(),
    pid: process.pid,
  };
  let restore: RestoreRun | undefined;
  return {
    identity,
    register(handler: RestoreRun) {
      restore = handler;
    },
    async discover(store: FileCrossReviewRunStore, signal: AbortSignal) {
      const directory = await realpath(host.location.directory);
      const { runs } = await store.listRecoverable(
        directory,
        identity.scope,
        identity.instance,
      );
      for (const run of runs) {
        if (signal.aborted) return;
        try {
          const owner = await host.session.get(
            { sessionID: run.ownerSessionID },
            { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) },
          );
          if (
            owner.id !== run.ownerSessionID ||
            owner.parentID ||
            !owner.location?.directory ||
            (await realpath(owner.location.directory)) !== directory
          )
            continue;
          await restore?.(run, signal);
        } catch {
          if (!signal.aborted)
            console.warn(
              `Cross-review ${run.runID}: automatic recovery unavailable; check status in the original parent`,
            );
        }
      }
    },
    async inspect(
      run: CrossReviewRun,
      reviewer: ReviewerRun,
      signal: AbortSignal,
    ) {
      const sessionID = reviewer.sessionID;
      const child = await host.session.get({ sessionID }, { signal });
      if (
        child.id !== sessionID ||
        child.parentID !== run.ownerSessionID ||
        !hasChildReviewPermissions(child.permissions) ||
        !child.location?.directory ||
        (await realpath(child.location.directory)) !==
          (await realpath(run.snapshot?.worktree ?? run.directory))
      )
        throw new Error("Cannot verify original reviewer binding");
      if (activity.has(sessionID)) return "busy" as const;
      // A cold event cache is not evidence that an execution has stopped.
      const timeout = AbortSignal.timeout(1000);
      try {
        await host.session.wait(
          { sessionID },
          { signal: AbortSignal.any([signal, timeout]) },
        );
      } catch (error) {
        if (!timeout.aborted || signal.aborted) throw error;
        return "busy" as const;
      }
      const messages = await host.session.context({ sessionID }, { signal });
      if (activity.has(sessionID)) return "busy" as const;
      const last = messages.at(-1);
      const prompt = messages.filter((m) => m.type === "user").at(-1);
      if (messages.length === 0 && reviewer.startedAt !== undefined)
        return "interrupted" as const;
      if (prompt?.id !== reviewer.messageID || hasCompactedHistory(messages)) {
        if (
          !prompt &&
          last?.type === "idle" &&
          last.outcome === "succeeded" &&
          hasCompactedHistory(messages)
        )
          return "terminal" as const;
        throw new Error("Cannot verify interrupted reviewer prompt");
      }
      if (last?.type === "idle") {
        if (last.outcome === "interrupted") return "interrupted" as const;
        if (last.outcome === "succeeded" || last.outcome === "failed")
          return "terminal" as const;
      }
      const assistant = messages.filter((m) => m.type === "assistant").at(-1);
      if (assistant?.finish === "stop") return "terminal" as const;
      if (
        assistant?.error?.type &&
        /abort|interrupt/i.test(assistant.error.type)
      )
        return "interrupted" as const;
      if (assistant?.error) return "terminal" as const;
      // A process kill can leave a persisted prompt without an idle marker.
      if (!assistant || !assistant.finish || assistant.finish === "tool-calls")
        return "interrupted" as const;
      throw new Error("Unknown reviewer outcome");
    },
  };
}
export type Recovery = Pick<
  ReturnType<typeof createRecovery>,
  "identity" | "register" | "inspect"
>;
