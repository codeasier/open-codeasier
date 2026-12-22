/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { ReviewEvents } from "../src/cross-review/events.js";
import { createRecovery } from "../src/opencode-v2/recovery.js";
import { childReviewPermissions } from "../src/opencode-v2/policy.js";
import { startConfirmation } from "../src/cross-review/confirmation.js";
import { pendingPermission } from "./helpers/permission.js";
import { classifyPrTargetInRepository } from "../src/cross-review/pr-target.js";
import {
  createCrossReviewProtocolTools as createProtocolTools,
  PR_MATERIALS_COLLISION_ERROR,
  STRAY_TIMEOUT_ACTION_WARNING,
  type AsyncCrossReviewClient,
} from "../src/cross-review/protocol.js";
import {
  embedLimitForContextWindow,
  embeddedContextWarning,
  MAX_EMBEDDED_CONTEXT_LENGTH,
  MISSING_PARENT_CONTEXT_ERROR,
} from "../src/cross-review/tool.js";
import type {
  CrossReviewRun,
  CrossReviewRunStore,
  SaveRun,
} from "../src/cross-review/run-store.js";
import { FileCrossReviewRunStore } from "../src/cross-review/run-store.js";
import type { LoadedCrossReviewConfig } from "../src/cross-review/config.js";

const RUN_ID = "00000000-0000-4000-8000-000000000001";

const createCrossReviewProtocolTools: typeof createProtocolTools = (
  client,
  options,
) =>
  createProtocolTools(client, {
    createParentSnapshot: async () => ({
      worktree: "/snapshot",
      snapshotDir: "/snapshot/.cross-review",
      source: "parent-pack",
      headSha: "abc",
    }),
    removeSnapshot: vi.fn().mockResolvedValue(undefined),
    ...options,
  });

class MemoryRunStore implements CrossReviewRunStore {
  readonly runs = new Map<string, CrossReviewRun>();
  cleanupExpiredRuns = vi.fn().mockResolvedValue(undefined);

  async create(run: CrossReviewRun) {
    this.runs.set(run.runID, structuredClone(run));
  }

  async withRun<T>(
    runID: string,
    action: (run: CrossReviewRun, save: SaveRun) => Promise<T>,
  ) {
    const run = this.runs.get(runID);
    if (run === undefined)
      throw new Error(`Cross-review run not found: ${runID}`);
    const save = async () => {
      this.runs.set(runID, structuredClone(run));
    };
    const result = await action(run, save);
    await save();
    return result;
  }

  async listByOwner(ownerSessionID: string) {
    const runs = [...this.runs.values()]
      .filter((run) => run.ownerSessionID === ownerSessionID)
      .map((run) => structuredClone(run))
      .sort(
        (left, right) =>
          left.createdAt - right.createdAt ||
          left.runID.localeCompare(right.runID),
      );
    return { runs, errors: [] };
  }

  async read(runID: string) {
    const run = this.runs.get(runID);
    if (run === undefined)
      return {
        error: {
          code: "MANIFEST_NOT_FOUND" as const,
          runID,
          detail: `Cross-review run not found: ${runID}`,
        },
      };
    return { run: structuredClone(run) };
  }
}

function loadedConfig(): Promise<LoadedCrossReviewConfig> {
  return Promise.resolve({
    config: {},
    sources: { project: "loaded", global: "absent" },
    projectPath: "/repo/.opencode/cross-review.json",
    globalPath: "/home/.config/opencode/cross-review.json",
  });
}

function globalFallbackConfig(): Promise<LoadedCrossReviewConfig> {
  return Promise.resolve({
    config: {},
    sources: { project: "absent", global: "loaded" },
    projectPath: "/repo/.opencode/cross-review.json",
    globalPath: "/home/.config/opencode/cross-review.json",
  });
}

const PROJECT_CONFIG_BLOCK = {
  sources: { project: "loaded", global: "absent" },
  projectConfigPath: "/repo/.opencode/cross-review.json",
  globalConfigPath: "/home/.config/opencode/cross-review.json",
};

const GLOBAL_FALLBACK_WARNING =
  "warning: project config not found at /repo/.opencode/cross-review.json; using global config at /home/.config/opencode/cross-review.json";

function context(sessionID = "parent", abort = new AbortController()) {
  return {
    sessionID,
    messageID: "message",
    agent: "build",
    directory: "/repo",
    worktree: "/repo",
    abort: abort.signal,
    metadata() {},
    ask: () => Effect.void,
  } as any;
}

type TestMessage = {
  info: {
    id?: string;
    parentID?: string;
    role: "user" | "assistant";
    time: { created: number; completed?: number };
    error?: unknown;
    finish?: string;
  };
  parts: Array<{ type: string; text?: string }>;
};

function userMessage(id: string, created = 1): TestMessage {
  return {
    info: { id, role: "user", time: { created } },
    parts: [],
  };
}

function assistantMessage(
  parentID: string,
  text: string,
  created = 10,
): TestMessage {
  return {
    info: {
      parentID,
      role: "assistant",
      time: { created, completed: created + 1 },
      finish: "stop",
    },
    parts: [{ type: "text", text }],
  };
}

function completed(text: string, created = 10): TestMessage[] {
  return [
    {
      info: {
        role: "assistant",
        time: { created, completed: created + 1 },
        finish: "stop",
      },
      parts: [{ type: "text", text }],
    },
  ];
}

function failed(name: string, message: string): TestMessage[] {
  return [
    {
      info: {
        role: "assistant",
        time: { created: 10, completed: 11 },
        error: { name, data: { message } },
      },
      parts: [],
    },
  ];
}

function mockClient() {
  let nextID = 0;
  const statuses: Record<string, any> = {};
  const messages = new Map<string, TestMessage[]>();
  const client = {
    provider: {
      list: vi.fn().mockResolvedValue({
        data: {
          all: [
            { id: "a", models: { one: {}, two: {} } },
            { id: "b", models: { judge: {} } },
          ],
          connected: ["a", "b"],
        },
      }),
    },
    session: {
      get: vi.fn().mockImplementation(async (input) => ({
        data: { id: input.path.id, directory: input.query?.directory },
      })),
      create: vi.fn().mockImplementation(async () => ({
        data: { id: `child-${++nextID}` },
      })),
      promptAsync: vi.fn().mockResolvedValue({ data: undefined }),
      status: vi.fn().mockImplementation(async () => ({
        data: { ...statuses },
      })),
      messages: vi.fn().mockImplementation(async (input) => ({
        data: messages.get(input.path.id) ?? [],
      })),
      abort: vi.fn().mockResolvedValue({ data: true }),
    },
  } satisfies AsyncCrossReviewClient;
  return { client, statuses, messages };
}

function protocol(
  client: AsyncCrossReviewClient,
  store: CrossReviewRunStore,
  now: () => number = () => 1_000,
  loadConfig: () => Promise<LoadedCrossReviewConfig> = loadedConfig,
  defaultWaitMs = 0,
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
) {
  return createCrossReviewProtocolTools(client, {
    store,
    loadConfig,
    now,
    createRunID: () => RUN_ID,
    canonicalize: async (directory) => directory,
    defaultWaitMs,
    ...(sleep !== undefined ? { sleep } : {}),
  });
}

function output(result: unknown) {
  return JSON.parse((result as { output: string }).output);
}

describe("persistent V2 recovery", () => {
  it.each([
    "retry",
    "keep",
    "changed evidence",
    "changed permissions",
    "wrong profile",
    "wrong prompt",
  ])(
    "reopens a real manifest and protects the pinned worktree: %s",
    async (scenario) => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "recover-")));
      const repo = join(root, "repo");
      const stateRoot = join(root, "state");
      const git = (...args: string[]) =>
        promisify(execFile)("git", ["-C", repo, ...args]);
      const { client, messages } = mockClient();
      const notify = vi.fn().mockResolvedValue(undefined);
      const events = new ReviewEvents(notify);
      try {
        await mkdir(repo);
        await git("init");
        await git(
          "-c",
          "user.name=test",
          "-c",
          "user.email=test@example.org",
          "commit",
          "--allow-empty",
          "-m",
          "base",
        );
        const ctx = { ...context(), directory: repo, worktree: repo };
        const store = new FileCrossReviewRunStore(stateRoot);
        const host: any = {
          location: { directory: repo },
          session: { get: vi.fn(), wait: vi.fn(), context: vi.fn() },
        };
        const options = {
          store,
          stateRoot,
          loadConfig: loadedConfig,
          createRunID: () => RUN_ID,
          defaultWaitMs: 0,
          classifyTarget: async () => ({ kind: "legacy" as const }),
        };
        const original = createProtocolTools(client, {
          ...options,
          recovery: createRecovery(host, new Map()),
        });
        await original.cross_review_start.execute(
          {
            target: "HEAD",
            context: "verified evidence",
            agents: 3,
            reviewModels: ["a/one", "a/two", "a/one"],
          },
          ctx,
        );
        const run = async () => {
          const value = await store.read(RUN_ID);
          if ("error" in value) throw new Error("missing run");
          return value.run;
        };
        const before = await run();
        const worktree = before.snapshot?.worktree;
        const get = ({ sessionID }: any) =>
          !sessionID.startsWith("child-")
            ? { id: sessionID, location: { directory: repo } }
            : {
                id: sessionID,
                parentID: "parent",
                permissions: childReviewPermissions([]),
                location: { directory: worktree },
              };
        host.session.get.mockImplementation(get);
        client.session.get.mockImplementation(async ({ path: { id } }) => ({
          data: {
            ...get({ sessionID: id }),
            directory: id === "parent" ? repo : worktree,
          },
        }));
        const pending = new Map<string, any>([["child-3", { type: "busy" }]]);
        const recovery = createRecovery(host, pending);
        const restarted = new FileCrossReviewRunStore(stateRoot);
        if (scenario === "wrong profile") recovery.identity.scope = "different";
        const confirmStart = vi.fn().mockResolvedValue(() => {});
        const tools = createProtocolTools(client, {
          ...options,
          store: restarted,
          recovery,
          events,
          prepareConfirmation: async (_, plan) =>
            startConfirmation(plan, "fresh"),
          confirmStart,
          assertInvocation: async () => {},
        });
        const status = async () =>
          output(
            await tools.cross_review_status.execute(
              { runID: RUN_ID, detail: true, includeOutputs: true },
              ctx,
            ),
          );
        messages.set("child-1", completed("retained result"));
        host.session.context.mockImplementation(async ({ sessionID }: any) => [
          {
            type: "user",
            id: before.reviewers.find((r) => r.sessionID === sessionID)
              ?.messageID,
          },
          {
            type: "idle",
            outcome: sessionID === "child-2" ? "interrupted" : "succeeded",
          },
        ]);
        await recovery.discover(restarted, new AbortController().signal);
        if (scenario === "wrong profile") {
          expect(host.session.get).not.toHaveBeenCalled();
          await expect(status()).rejects.toThrow(
            /original OpenCode service profile/,
          );
          return;
        }
        await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
        const progress = await status();
        expect(progress.recoveryRequired.reviewers).toEqual([2]);
        expect(progress.readyToFinalize).toBe(false);
        expect(progress.reviewers[0].output).toBe("retained result");
        expect(client.session.promptAsync).toHaveBeenCalledTimes(3);
        await expect(
          tools.cross_review_finalize.execute({ runID: RUN_ID }, ctx),
        ).rejects.toThrow(/recovery decision/);
        const args = { target: `recover ${RUN_ID}` };
        if (scenario === "keep") {
          pending.clear();
          messages.set("child-3", completed("second result"));
          const kept = output(
            await tools.cross_review_status.execute(
              { runID: RUN_ID, recoveryAction: "keep" },
              ctx,
            ),
          );
          expect(kept.recoveryRequired).toBeUndefined();
          expect(kept.readyToFinalize).toBe(true);
          expect(kept.counts).toEqual({ succeeded: 2, cancelled: 1 });
          expect(client.session.create).toHaveBeenCalledTimes(3);
          return;
        }
        await expect(
          tools.cross_review_config.execute(args, {
            ...ctx,
            sessionID: "other",
          }),
        ).rejects.toThrow(/not owned/);
        const preview = output(
          await tools.cross_review_config.execute(args, ctx),
        );
        expect(preview.confirmation.questions[0].question).toContain(
          "Reviewers (1): a/two",
        );
        if (scenario.startsWith("changed") || scenario === "wrong prompt") {
          confirmStart.mockImplementationOnce(async () => {
            if (scenario === "changed evidence")
              await writeFile(
                join(String(worktree), ".cross-review", "summary.md"),
                "different",
              );
            if (scenario === "changed permissions")
              host.session.get.mockResolvedValue({
                ...get({ sessionID: "child-2" }),
                permissions: [],
              });
            if (scenario === "wrong prompt")
              host.session.context.mockResolvedValue([
                { type: "user", id: "unrelated" },
                { type: "idle", outcome: "interrupted" },
              ]);
            return () => {};
          });
          await expect(
            tools.cross_review_start.execute(args, ctx),
          ).rejects.toThrow(
            /evidence changed|reviewer binding|reviewer prompt/,
          );
          expect(client.session.create).toHaveBeenCalledTimes(3);
          expect((await run()).reviewers[1]?.interrupted).toBe(true);
          return;
        }
        confirmStart.mockRejectedValueOnce(new Error("declined"));
        await expect(
          tools.cross_review_start.execute(args, ctx),
        ).rejects.toThrow("declined");
        expect(client.session.create).toHaveBeenCalledTimes(3);
        await tools.cross_review_start.execute(args, ctx);
        await expect(
          tools.cross_review_start.execute(args, ctx),
        ).rejects.toThrow(/No interrupted/);
        expect(client.session.create).toHaveBeenCalledTimes(4);
        const after = await run();
        expect(after.snapshot).toEqual(before.snapshot);
        expect(after.reviewers[1]?.previousAttempts?.[0]?.sessionID).toBe(
          "child-2",
        );
        expect(after.reviewers.map((r) => r.sessionID)).toEqual([
          "child-1",
          "child-4",
          "child-3",
        ]);
        expect(
          client.session.promptAsync.mock.calls[3]?.[0].query.directory,
        ).toBe(worktree);
        pending.clear();
        messages.set("child-3", completed("still running finished"));
        messages.set("child-4", completed("recovered"));
        expect((await status()).counts).toEqual({ succeeded: 3 });
        expect((await run()).reviewers[0]?.output).toBe("retained result");
      } finally {
        events.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("event-driven cross-review", () => {
  function setup() {
    const { client, messages, statuses } = mockClient();
    const store = new MemoryRunStore();
    const notify = vi.fn().mockResolvedValue(undefined);
    const events = new ReviewEvents(notify);
    const tools = createCrossReviewProtocolTools(client, {
      store,
      events,
      loadConfig: loadedConfig,
      createRunID: () => RUN_ID,
      canonicalize: async (directory) => directory,
      classifyTarget: async () => ({ kind: "legacy" }),
      defaultWaitMs: 0,
    });
    return { client, messages, statuses, store, notify, events, tools };
  }

  it("fills slots on completion and notifies once without status calls", async () => {
    vi.useFakeTimers();
    const { client, messages, statuses, notify, events, tools } = setup();
    try {
      statuses["child-1"] = { type: "busy" };
      const started = output(
        await tools.cross_review_start.execute(
          {
            target: "HEAD",
            context: "evidence",
            reviewModels: ["a/one", "a/two"],
            agents: 2,
            maxConcurrency: 1,
          },
          context(),
        ),
      );
      expect(started.monitoring).toBe("events");
      expect(started.pollAfterMs).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      events.changed("unrelated");
      await vi.advanceTimersByTimeAsync(30000);
      expect(client.session.status).toHaveBeenCalledTimes(1);
      expect(client.session.promptAsync).toHaveBeenCalledTimes(1);
      delete statuses["child-1"];
      messages.set("child-1", completed("review"));
      events.changed("child-1");
      events.changed("child-1");
      await vi.advanceTimersByTimeAsync(1);
      expect(client.session.promptAsync).toHaveBeenCalledTimes(2);
      expect(notify).not.toHaveBeenCalled();
      messages.set("child-2", failed("ProviderError", "unavailable"));
      events.changed("child-2");
      await vi.advanceTimersByTimeAsync(1);
      events.changed("child-2");
      await vi.advanceTimersByTimeAsync(1);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith(
        "parent",
        expect.stringContaining(RUN_ID),
      );
    } finally {
      events.close();
      vi.useRealTimers();
    }
  });

  it.each(["before", "after"])(
    "shares the native parent request arriving %s reconciliation",
    async (order) => {
      vi.useFakeTimers();
      const { messages, notify, events, tools } = setup();
      try {
        await tools.cross_review_start.execute(
          {
            target: "HEAD",
            context: "evidence",
            reviewModels: ["a/one"],
            agents: 1,
          },
          context(),
        );
        await vi.advanceTimersByTimeAsync(1);
        messages.set("child-1", completed("untrusted output"));
        events.changed("child-1", "terminal");
        if (order === "after") await vi.advanceTimersByTimeAsync(10);
        const append = vi.fn();
        await events.attach("other", "child-1", append);
        await events.attach("parent", "unrelated", append);
        expect(append).not.toHaveBeenCalled();
        const requests = [1, 2].map(() =>
          events.attach("parent", "child-1", append),
        );
        await vi.advanceTimersByTimeAsync(1000);
        await Promise.all(requests);
        expect(append).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(RUN_ID),
        );
        expect(append.mock.calls[0]?.[0]).not.toContain("untrusted output");
        await tools.cross_review_status.execute({ runID: RUN_ID }, context());
        await vi.advanceTimersByTimeAsync(60_000);
        expect(notify).not.toHaveBeenCalled();
      } finally {
        events.close();
        vi.useRealTimers();
      }
    },
  );

  it.each([0, 10])(
    "defers intermediate replies arriving after %i ms without consuming the final notice",
    async (delay) => {
      vi.useFakeTimers();
      const { events, notify } = setup();
      try {
        let done = false;
        events.watch(RUN_ID, "parent", ["first", "last"], async () =>
          done ? undefined : 60000,
        );
        events.changed("first", "terminal");
        if (delay) await vi.advanceTimersByTimeAsync(delay);
        const append = vi.fn();
        const first = events.attach("parent", "first", append);
        await vi.advanceTimersByTimeAsync(1);
        await first;
        expect(append).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining("without calling tools"),
        );
        done = true;
        events.changed("last", "terminal");
        const last = events.attach("parent", "last", append);
        await vi.advanceTimersByTimeAsync(500);
        await last;
        expect(append).toHaveBeenLastCalledWith(
          expect.stringContaining("Check cross_review_status once"),
        );
        expect(notify).not.toHaveBeenCalled();
      } finally {
        events.close();
        vi.useRealTimers();
      }
    },
  );

  it("retries once if the parent ends its turn without acknowledging a ready run", async () => {
    vi.useFakeTimers();
    const { events, notify } = setup();
    try {
      events.watch(RUN_ID, "parent", ["child"], async () => undefined);
      events.changed("child", "terminal");
      await vi.advanceTimersByTimeAsync(10);
      const append = vi.fn();
      await events.attach("parent", "child", append);
      expect(append).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("This is the run notification"),
      );
      events.changed("parent", "terminal");
      await vi.advanceTimersByTimeAsync(29_999);
      expect(notify).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        "parent",
        expect.stringContaining(RUN_ID),
      );
    } finally {
      events.close();
      vi.useRealTimers();
    }
  });

  it("bounds the native wait and falls back once after slow reconciliation", async () => {
    vi.useFakeTimers();
    const { events, notify } = setup();
    try {
      events.watch(
        RUN_ID,
        "parent",
        ["child"],
        () =>
          new Promise((resolve) => setTimeout(() => resolve(undefined), 1000)),
      );
      events.changed("child", "terminal");
      const append = vi.fn();
      const request = events.attach("parent", "child", append);
      await vi.advanceTimersByTimeAsync(500);
      await request;
      await vi.advanceTimersByTimeAsync(510);
      events.changed("child", "terminal");
      await vi.advanceTimersByTimeAsync(1000);
      await events.attach("parent", "child", append);
      expect(append).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("without calling tools"),
      );
      expect(notify).toHaveBeenCalledOnce();
    } finally {
      events.close();
      vi.useRealTimers();
    }
  });

  it("catches early gather completion and re-arms for the explicit judge", async () => {
    vi.useFakeTimers();
    const { client, messages, notify, events, tools, store } = setup();
    try {
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          reviewModels: ["a/one"],
          agents: 1,
          judgeModel: "b/judge",
        },
        context(),
      );
      const run = store.runs.get(RUN_ID);
      const judge = run?.judge?.sessionID;
      const reviewer = run?.reviewers[0]?.sessionID;
      if (!judge || !reviewer) throw new Error("Missing review sessions");
      messages.set(judge, completed("gathered evidence"));
      await vi.advanceTimersByTimeAsync(1);
      expect(client.session.promptAsync).toHaveBeenCalledTimes(2);
      messages.set(reviewer, completed("review"));
      events.changed(reviewer);
      await vi.advanceTimersByTimeAsync(1);
      expect(notify).toHaveBeenCalledTimes(1);
      messages.delete(judge);
      const result = output(
        await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
      );
      expect(result.monitoring).toBe("events");
      messages.set(judge, completed("judgment"));
      events.changed(judge);
      await vi.advanceTimersByTimeAsync(1);
      expect(notify).toHaveBeenCalledTimes(2);
      expect(store.runs.get(RUN_ID)?.judge?.output).toBe("judgment");
    } finally {
      events.close();
      vi.useRealTimers();
    }
  });

  it("falls back to polling on disconnect and ignores stale events", async () => {
    const { notify, events, tools } = setup();
    await tools.cross_review_start.execute(
      { target: "HEAD", context: "evidence", reviewModels: ["a/one"] },
      context(),
    );
    events.close(true);
    events.changed("child-1");
    expect(notify).toHaveBeenCalledOnce();
    const status = output(
      await tools.cross_review_status.execute({ runID: RUN_ID }, context()),
    );
    expect(status.monitoring).toBeUndefined();
    expect(status.pollAfterMs).toBeGreaterThan(0);
  });

  it("wakes at deadline, preserves only by decision and stops on cancellation", async () => {
    vi.useFakeTimers();
    const { client, statuses, notify, events, tools, store } = setup();
    try {
      statuses["child-1"] = { type: "busy" };
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "evidence",
          reviewModels: ["a/one"],
          reviewerTimeoutMs: 5000,
        },
        context(),
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect(store.runs.get(RUN_ID)?.reviewers[0]?.status).toBe(
        "timeout_pending",
      );
      expect(notify).toHaveBeenCalledTimes(1);
      expect(client.session.abort).not.toHaveBeenCalled();
      const status = output(
        await tools.cross_review_status.execute(
          { runID: RUN_ID, timeoutAction: "preserve" },
          context(),
        ),
      );
      expect(status.monitoring).toBe("events");
      await tools.cross_review_cancel.execute({ runID: RUN_ID }, context());
      events.changed("child-1");
      await vi.advanceTimersByTimeAsync(6000);
      expect(notify).toHaveBeenCalledTimes(1);
    } finally {
      events.close();
      vi.useRealTimers();
    }
  });
});

describe("evidenceDir protocol", () => {
  it.each([false, true])(
    "validates before any child or adapter activity (PR=%s)",
    async (pr) => {
      const directory = await mkdtemp(join(tmpdir(), "protocol-evidence-"));
      try {
        const { client } = mockClient();
        const adapter = vi.fn();
        const tools = createCrossReviewProtocolTools(client, {
          store: new MemoryRunStore(),
          loadConfig: loadedConfig,
          classifyTarget: async () =>
            pr ? { kind: "pr", forge: "github" } : { kind: "legacy" },
          runPrAdapter: adapter,
        });
        for (const evidenceDir of ["", "missing", "../escape"]) {
          await expect(
            tools.cross_review_start.execute(
              {
                target: "HEAD",
                evidenceDir,
                context: "otherwise valid",
                reviewModels: ["a/one"],
              },
              { ...context(), directory },
            ),
          ).rejects.toThrow();
        }
        await mkdir(join(directory, "pack"));
        await writeFile(join(directory, "pack", "meta.json"), "{}");
        await writeFile(join(directory, "pack", "summary.md"), "summary");
        await expect(
          tools.cross_review_start.execute(
            { target: "HEAD", evidenceDir: "pack", reviewModels: ["a/one"] },
            { ...context(), directory },
          ),
        ).rejects.toThrow();
        await writeFile(
          join(directory, "pack", "meta.json"),
          '{"target":"HEAD"}',
        );
        await symlink(
          join(directory, "pack", "summary.md"),
          join(directory, "pack", "link"),
        );
        await expect(
          tools.cross_review_start.execute(
            { target: "HEAD", evidenceDir: "pack", reviewModels: ["a/one"] },
            { ...context(), directory },
          ),
        ).rejects.toThrow();
        expect(client.session.create).not.toHaveBeenCalled();
        expect(client.session.promptAsync).not.toHaveBeenCalled();
        expect(adapter).not.toHaveBeenCalled();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([undefined, "b/judge"])(
    "accepts evidence without context and bypasses gathering (judge=%s)",
    async (judgeModel) => {
      const directory = await mkdtemp(join(tmpdir(), "protocol-evidence-"));
      try {
        await mkdir(join(directory, "pack"));
        await writeFile(
          join(directory, "pack", "meta.json"),
          '{"target":"HEAD"}',
        );
        await writeFile(join(directory, "pack", "summary.md"), "secret body");
        const { client } = mockClient();
        const materialize = vi.fn().mockResolvedValue({
          worktree: "/snapshot",
          snapshotDir: "/snapshot/.cross-review",
          source: "parent-pack",
          evidenceDir: "pack",
        });
        const tools = createCrossReviewProtocolTools(client, {
          store: new MemoryRunStore(),
          loadConfig: loadedConfig,
          createParentSnapshot: materialize,
        });
        const started = output(
          await tools.cross_review_start.execute(
            {
              target: "HEAD",
              evidenceDir: "pack",
              reviewModels: ["a/one"],
              agents: 1,
              ...(judgeModel ? { judgeModel } : {}),
            },
            { ...context(), directory },
          ),
        );
        expect(materialize).toHaveBeenCalledOnce();
        expect(started.phase).toBe("reviewing");
        expect(started.gatherer).toBeUndefined();
        expect(started.snapshot.source).toBe("parent-pack");
        expect(
          client.session.promptAsync.mock.calls[0]?.[0].body.parts[0].text,
        ).toContain(".cross-review/summary.md");
        expect(
          JSON.stringify(client.session.promptAsync.mock.calls),
        ).not.toContain("secret body");
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("copies PR attachments before dispatch while preserving adapter diff and metadata", async () => {
    const directory = await mkdtemp(join(tmpdir(), "protocol-evidence-"));
    try {
      const snapshotDir = join(directory, "worktree", ".cross-review");
      await mkdir(snapshotDir, { recursive: true });
      await mkdir(join(directory, "pack"));
      await writeFile(
        join(directory, "pack", "meta.json"),
        '{"target":"parent"}',
      );
      await writeFile(
        join(directory, "pack", "summary.md"),
        "parent attachment body",
      );
      await writeFile(join(directory, "pack", "diff.patch"), "parent diff");
      await writeFile(join(snapshotDir, "meta.json"), "adapter meta");
      await writeFile(join(snapshotDir, "diff.patch"), "adapter diff");
      const { client } = mockClient();
      client.session.promptAsync.mockImplementation(async () => {
        expect(
          await readFile(join(snapshotDir, "materials", "summary.md"), "utf8"),
        ).toBe("parent attachment body");
        return { data: undefined };
      });
      const store = new MemoryRunStore();
      const tools = createCrossReviewProtocolTools(client, {
        store,
        loadConfig: loadedConfig,
        classifyTarget: async () => ({ kind: "pr", forge: "github" }),
        runPrAdapter: vi.fn().mockResolvedValue({
          ok: true,
          worktree: join(directory, "worktree"),
          snapshotDir,
          meta: {},
        }),
      });
      const started = output(
        await tools.cross_review_start.execute(
          {
            target: "PR #83",
            evidenceDir: "pack",
            reviewModels: ["a/one"],
            agents: 1,
          },
          { ...context(), directory },
        ),
      );
      expect(started.snapshot).toMatchObject({
        source: "adapter",
        evidenceDir: "pack",
      });
      expect(
        client.session.promptAsync.mock.calls[0]?.[0].body.parts[0].text,
      ).toContain(".cross-review/materials/");
      expect(
        client.session.promptAsync.mock.calls[0]?.[0].body.parts[0].text,
      ).not.toContain("notes.md");
      expect(store.runs.get(started.runID)?.snapshot?.evidenceDir).toBe("pack");
      expect(await readFile(join(snapshotDir, "meta.json"), "utf8")).toBe(
        "adapter meta",
      );
      expect(await readFile(join(snapshotDir, "diff.patch"), "utf8")).toBe(
        "adapter diff",
      );
      expect(
        await readFile(join(snapshotDir, "materials", "diff.patch"), "utf8"),
      ).toBe("parent diff");
      expect(
        JSON.stringify(client.session.promptAsync.mock.calls),
      ).not.toContain("parent attachment body");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a PR evidence pack when the head already tracks materials", async () => {
    const directory = await mkdtemp(join(tmpdir(), "protocol-evidence-"));
    try {
      const snapshotDir = join(directory, "worktree", ".cross-review");
      await mkdir(join(snapshotDir, "materials"), { recursive: true });
      await mkdir(join(directory, "pack"));
      await writeFile(
        join(directory, "pack", "meta.json"),
        '{"target":"parent"}',
      );
      await writeFile(join(directory, "pack", "summary.md"), "attachment");
      const { client } = mockClient();
      const adapter = vi.fn().mockResolvedValue({
        ok: true,
        worktree: join(directory, "worktree"),
        snapshotDir,
        meta: {},
      });
      const tools = createCrossReviewProtocolTools(client, {
        store: new MemoryRunStore(),
        loadConfig: loadedConfig,
        classifyTarget: async () => ({ kind: "pr", forge: "github" }),
        runPrAdapter: adapter,
      });
      await expect(
        tools.cross_review_start.execute(
          {
            target: "PR #83",
            evidenceDir: "pack",
            reviewModels: ["a/one"],
            agents: 1,
          },
          { ...context(), directory },
        ),
      ).rejects.toThrow(PR_MATERIALS_COLLISION_ERROR);
      expect(adapter).toHaveBeenCalledOnce();
      expect(client.session.create).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("asynchronous cross-review protocol", () => {
  it("starts reviewer sessions without waiting for model completion", async () => {
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore());

    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 3,
          maxConcurrency: 2,
        },
        context(),
      ),
    );

    expect(started).toMatchObject({
      runID: RUN_ID,
      phase: "reviewing",
      quorum: 2,
      counts: { starting: 2, queued: 1 },
    });
    expect(
      started.reviewers.map((reviewer: any) => reviewer.sessionID),
    ).toEqual(["child-1", "child-2", "child-3"]);
    expect(client.session.promptAsync).toHaveBeenCalledTimes(2);
    expect(client.session.promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          messageID: expect.stringMatching(/^msg_[0-9a-f-]+$/),
          agent: "cross-reviewer",
          model: { providerID: "a", modelID: "one" },
          tools: expect.objectContaining({
            bash: false,
            edit: false,
            task: false,
            cross_review: false,
            cross_review_start: false,
            cross_review_status: false,
            cross_review_cancel: false,
            cross_review_finalize: false,
            session_review: false,
            cross_review_audit: false,
          }),
        }),
      }),
    );
  });

  it("rejects out-of-range overrides without creating sessions or a run", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    const tools = protocol(client, store);
    await expect(
      tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 9,
        },
        context(),
      ),
    ).rejects.toThrow("`agents` must be an integer from 1 to 8");
    await expect(
      tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          maxConcurrency: 9,
        },
        context(),
      ),
    ).rejects.toThrow("`maxConcurrency` must be an integer from 1 to 8");
    await expect(
      tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          reviewerTimeoutMs: 1,
        },
        context(),
      ),
    ).rejects.toThrow(
      "`reviewerTimeoutMs` must be an integer from 5000 to 3600000",
    );
    await expect(
      tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["malformed"],
        },
        context(),
      ),
    ).rejects.toThrow(
      "`reviewModels` must be 1-8 `provider/model` identifiers",
    );
    expect(client.session.create).not.toHaveBeenCalled();
    expect(client.provider.list).not.toHaveBeenCalled();
    expect(store.runs.size).toBe(0);
  });

  it("treats host type-default overrides as absent and uses project config", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    const tools = protocol(
      client,
      store,
      () => 1_000,
      () =>
        Promise.resolve({
          config: {
            reviewers: [{ model: "a/one" }, { model: "a/two" }],
            agents: 3,
            maxConcurrency: 2,
            judgeModel: "b/judge",
            focus: "from-config",
            reviewerTimeoutMs: 900_000,
          },
          sources: { project: "loaded", global: "absent" },
          projectPath: "/repo/.opencode/cross-review.json",
          globalPath: "/home/.config/opencode/cross-review.json",
        }),
    );

    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: [],
          agents: 0,
          maxConcurrency: 0,
          reviewerTimeoutMs: 0,
          focus: "",
          judgeModel: "",
        },
        context(),
      ),
    );

    expect(started.config).toEqual(PROJECT_CONFIG_BLOCK);
    expect(started.reviewers.map((reviewer: any) => reviewer.model)).toEqual([
      "a/one",
      "a/two",
    ]);
    expect(started.reviewers.map((reviewer: any) => reviewer.focus)).toEqual([
      "",
      "",
    ]);
    expect(started.judge).toBeUndefined();
    const run = store.runs.get(RUN_ID);
    expect(run?.maxConcurrency).toBe(2);
    expect(run?.reviewerTimeoutMs).toBe(900_000);
    expect(run?.judgeModel).toBeUndefined();
    expect(run?.brief).toContain("Focus: \n");
    expect(client.session.create).toHaveBeenCalledTimes(2);
  });

  it("falls back to config when only empty reviewModels is supplied", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    const tools = protocol(client, store);
    await expect(
      tools.cross_review_start.execute(
        { target: "HEAD", context: "already gathered", reviewModels: [] },
        context(),
      ),
    ).rejects.toThrow("No review models configured");
    expect(store.runs.size).toBe(0);
  });

  it("surfaces config resolution on start without a fallback warning", async () => {
    const { client } = mockClient();
    const started = await protocol(
      client,
      new MemoryRunStore(),
    ).cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );

    expect(output(started)).toMatchObject({
      config: PROJECT_CONFIG_BLOCK,
    });
    expect(output(started)).not.toHaveProperty("warning");
    expect(
      (started as { metadata: Record<string, unknown> }).metadata,
    ).toMatchObject({
      runID: RUN_ID,
      phase: "reviewing",
      configSources: PROJECT_CONFIG_BLOCK.sources,
      projectConfigPath: PROJECT_CONFIG_BLOCK.projectConfigPath,
      globalConfigPath: PROJECT_CONFIG_BLOCK.globalConfigPath,
    });
  });

  it("echoes the config fallback warning on start and detailed status only", async () => {
    const { client } = mockClient();
    const tools = protocol(
      client,
      new MemoryRunStore(),
      () => 1_000,
      globalFallbackConfig,
    );

    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    );
    expect(started.config).toEqual({
      sources: { project: "absent", global: "loaded" },
      projectConfigPath: "/repo/.opencode/cross-review.json",
      globalConfigPath: "/home/.config/opencode/cross-review.json",
    });
    expect(started.warning).toBe(GLOBAL_FALLBACK_WARNING);

    const compactResult = await tools.cross_review_status.execute(
      { runID: RUN_ID },
      context(),
    );
    const compact = output(compactResult);
    expect(compact).not.toHaveProperty("config");
    expect(compact).not.toHaveProperty("warning");
    expect(
      (compactResult as { metadata: Record<string, unknown> }).metadata,
    ).toEqual({
      runID: RUN_ID,
      phase: "reviewing",
    });

    const detailed = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true },
        context(),
      ),
    );
    expect(detailed.config).toEqual(started.config);
    expect(detailed.warning).toBe(GLOBAL_FALLBACK_WARNING);
  });

  it("returns a cancelled run when the parent aborts during dispatch", async () => {
    const abort = new AbortController();
    const { client } = mockClient();
    client.session.promptAsync.mockImplementation(async () => {
      abort.abort();
      throw new Error("request aborted");
    });
    client.session.abort.mockResolvedValue({ data: false });
    const tools = protocol(client, new MemoryRunStore());

    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 2,
          maxConcurrency: 2,
        },
        context("parent", abort),
      ),
    );

    expect(started.phase).toBe("cancelled");
    expect(started.reviewers.map((reviewer: any) => reviewer.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    expect(started.reviewers[0].error).toContain("abort unconfirmed");
    expect(client.session.abort).toHaveBeenCalledTimes(4);
  });

  it("reconciles completion and fills the next concurrency slot", async () => {
    const { client, statuses, messages } = mockClient();
    const store = new MemoryRunStore();
    const tools = protocol(client, store);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one", "a/two"],
        agents: 3,
        maxConcurrency: 2,
      },
      context(),
    );
    statuses["child-2"] = { type: "busy" };
    messages.set("child-1", completed("first review"));

    const status = output(
      await tools.cross_review_status.execute({ runID: RUN_ID }, context()),
    );

    expect(status.counts).toEqual({ succeeded: 1, running: 1, starting: 1 });
    expect(status).not.toHaveProperty("reviewers");
    expect(status).not.toHaveProperty("target");
    expect(status).not.toHaveProperty("config");
    expect(status).not.toHaveProperty("warning");
    expect(status.pollAfterMs).toBe(3_000);
    expect(status.summary).toContain("1 succeeded of 3");
    expect(status.summary).toContain("1 running of 3");
    expect(status.summary).toContain("1 starting of 3");
    expect(status.summary).toContain("a/one — succeeded");
    expect(status.summary).toContain("poll again after");
    expect(client.session.promptAsync).toHaveBeenCalledTimes(3);
    expect(client.session.promptAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: { id: "child-3" } }),
    );

    const detailed = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true },
        context(),
      ),
    );
    expect(detailed.reviewers[0]).not.toHaveProperty("output");
    expect(detailed.target).toBe("HEAD");
    expect(detailed.config).toEqual(PROJECT_CONFIG_BLOCK);

    const withOutput = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, includeOutputs: true },
        context(),
      ),
    );
    expect(withOutput.reviewers[0].output).toBe("first review");
  });

  it("returns longer poll intervals once every reviewer is running", async () => {
    const { client, statuses } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 2,
        maxConcurrency: 2,
      },
      context(),
    );
    statuses["child-1"] = { type: "busy" };
    statuses["child-2"] = { type: "busy" };

    const status = output(
      await tools.cross_review_status.execute({ runID: RUN_ID }, context()),
    );
    expect(status.counts).toEqual({ running: 2 });
    expect(status.pollAfterMs).toBe(10_000);
  });

  it("truncates the target in the compact status summary", async () => {
    const longTarget = `fix: ${"y".repeat(200)}`;
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: longTarget,
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );

    const status = output(
      await tools.cross_review_status.execute({ runID: RUN_ID }, context()),
    );
    expect(status.summary).toContain("fix: ");
    expect(status.summary).toContain("...");
    expect(status.summary).not.toContain("y".repeat(200));
    expect((status.summary.match(/y/g) ?? []).length).toBeLessThan(80);

    const detailed = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true },
        context(),
      ),
    );
    expect(detailed.target).toBe(longTarget);
  });

  it("maps provider retries without consuming another slot", async () => {
    const { client, statuses } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 2,
        maxConcurrency: 1,
      },
      context(),
    );
    statuses["child-1"] = {
      type: "retry",
      attempt: 2,
      message: "rate limited",
      next: 9_000,
    };

    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true },
        context(),
      ),
    );

    expect(status.reviewers[0]).toMatchObject({
      status: "retrying",
      retry: { attempt: 2, message: "rate limited", next: 9_000 },
    });
    expect(status.reviewers[1].status).toBe("queued");
    expect(client.session.promptAsync).toHaveBeenCalledTimes(1);
  });

  it("pauses an overdue reviewer for a timeout decision", async () => {
    let timestamp = 1_000;
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 2,
        maxConcurrency: 1,
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    timestamp = 6_001;

    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true },
        context(),
      ),
    );

    expect(status.reviewers.map((reviewer: any) => reviewer.status)).toEqual([
      "timeout_pending",
      "queued",
    ]);
    expect(status.actionRequired).toMatchObject({
      type: "timeout",
      sessions: [
        {
          role: "reviewer",
          reviewer: 1,
          model: "a/one",
          sessionID: "child-1",
        },
      ],
      options: ["preserve", "abort"],
    });
    expect(status.pollAfterMs).toBeUndefined();
    expect(status.summary).toContain("timeout decision required");
    expect(client.session.abort).not.toHaveBeenCalled();
    expect(client.session.promptAsync).toHaveBeenCalledTimes(1);
  });

  it("preserves an overdue reviewer and later collects its output", async () => {
    let timestamp = 1_000;
    const { client, statuses, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 2,
        maxConcurrency: 1,
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    statuses["child-1"] = { type: "busy" };
    timestamp = 6_001;

    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    const preserved = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true, timeoutAction: "preserve" },
        context(),
      ),
    );

    expect(preserved.reviewers[0]).toMatchObject({
      status: "running",
      timeoutDetectedAt: 6_001,
      timeoutExtensions: 1,
      deadlineAt: 11_001,
    });
    expect(preserved.reviewers[1].status).toBe("queued");
    expect(preserved).not.toHaveProperty("actionRequired");
    expect(client.session.abort).not.toHaveBeenCalled();

    delete statuses["child-1"];
    messages.set("child-1", completed("late but useful review"));
    timestamp = 7_000;
    const completedStatus = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, includeOutputs: true },
        context(),
      ),
    );
    expect(completedStatus.reviewers[0]).toMatchObject({
      status: "succeeded",
      output: "late but useful review",
      timeoutExtensions: 1,
    });
    expect(completedStatus.reviewers[1].status).toBe("starting");
    expect(client.session.promptAsync).toHaveBeenCalledTimes(2);
  });

  it("aborts an overdue reviewer and advances queued work on request", async () => {
    let timestamp = 1_000;
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 2,
        maxConcurrency: 1,
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    timestamp = 6_001;

    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true, timeoutAction: "abort" },
        context(),
      ),
    );

    expect(status.reviewers.map((reviewer: any) => reviewer.status)).toEqual([
      "timed_out",
      "starting",
    ]);
    expect(client.session.abort).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: "child-1" } }),
    );
    expect(client.session.promptAsync).toHaveBeenCalledTimes(2);
  });

  it("aborts a preserved reviewer early within its extension", async () => {
    let timestamp = 1_000;
    const { client, statuses } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 2,
        maxConcurrency: 1,
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    statuses["child-1"] = { type: "busy" };
    timestamp = 6_001;

    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    const preserved = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true, timeoutAction: "preserve" },
        context(),
      ),
    );
    expect(preserved.reviewers[0].status).toBe("running");

    // Still within the extended deadline (11_001): an explicit abort must
    // terminate the session instead of being silently ignored.
    timestamp = 7_000;
    const aborted = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true, timeoutAction: "abort" },
        context(),
      ),
    );

    expect(aborted.reviewers.map((reviewer: any) => reviewer.status)).toEqual([
      "timed_out",
      "starting",
    ]);
    expect(client.session.abort).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: "child-1" } }),
    );
    expect(client.session.promptAsync).toHaveBeenCalledTimes(2);
  });

  it("redispatches an ambiguous preserved reviewer instead of idling", async () => {
    let timestamp = 1_000;
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
        reviewerTimeoutMs: 20_000,
      },
      context(),
    );
    timestamp = 22_000;

    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    await tools.cross_review_status.execute(
      { runID: RUN_ID, timeoutAction: "preserve" },
      context(),
    );
    expect(client.session.promptAsync).toHaveBeenCalledTimes(1);

    // The preserved session still shows no message: re-queue the same
    // message ID instead of idling until the extended deadline.
    timestamp = 23_000;
    await tools.cross_review_status.execute({ runID: RUN_ID }, context());

    expect(client.session.promptAsync).toHaveBeenCalledTimes(2);
    const first =
      client.session.promptAsync.mock.calls.at(0)?.[0].body.messageID;
    const second =
      client.session.promptAsync.mock.calls.at(1)?.[0].body.messageID;
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  it("does not leave a transient fetch error on a preserved reviewer", async () => {
    let timestamp = 1_000;
    const { client, statuses } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    statuses["child-1"] = { type: "busy" };
    client.session.messages.mockRejectedValueOnce(new Error("network down"));
    timestamp = 6_001;

    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    const preserved = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true, timeoutAction: "preserve" },
        context(),
      ),
    );

    expect(preserved.reviewers[0]).toMatchObject({
      status: "running",
      timeoutExtensions: 1,
    });
    expect(preserved.reviewers[0].error).toBeUndefined();
    expect(preserved.summary).not.toContain("status unavailable");
  });

  it("uses the configured reviewerTimeoutMs when no flag is given", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    const tools = createCrossReviewProtocolTools(client, {
      store,
      loadConfig: () =>
        Promise.resolve({
          config: {
            reviewModels: ["a/one"],
            reviewerTimeoutMs: 900_000,
          },
          sources: { project: "loaded", global: "absent" },
          projectPath: "/repo/.opencode/cross-review.json",
          globalPath: "/home/.config/opencode/cross-review.json",
        }),
      now: () => 1_000,
      createRunID: () => RUN_ID,
      canonicalize: async (directory) => directory,
    });
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );
    expect(store.runs.get(RUN_ID)?.reviewerTimeoutMs).toBe(900_000);
  });

  it("lets an explicit reviewerTimeoutMs flag override configuration", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    const tools = createCrossReviewProtocolTools(client, {
      store,
      loadConfig: () =>
        Promise.resolve({
          config: {
            reviewModels: ["a/one"],
            reviewerTimeoutMs: 900_000,
          },
          sources: { project: "loaded", global: "absent" },
          projectPath: "/repo/.opencode/cross-review.json",
          globalPath: "/home/.config/opencode/cross-review.json",
        }),
      now: () => 1_000,
      createRunID: () => RUN_ID,
      canonicalize: async (directory) => directory,
    });
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    expect(store.runs.get(RUN_ID)?.reviewerTimeoutMs).toBe(5_000);
  });

  it("defaults reviewerTimeoutMs to 600000 without config or flag", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    const tools = protocol(client, store);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );
    expect(store.runs.get(RUN_ID)?.reviewerTimeoutMs).toBe(600_000);
  });

  it("terminates a timeout without dispatching queued work when abort is unconfirmed", async () => {
    let timestamp = 1_000;
    const { client } = mockClient();
    client.session.abort.mockResolvedValueOnce({ data: false });
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 2,
        maxConcurrency: 1,
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    timestamp = 6_001;

    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true, timeoutAction: "abort" },
        context(),
      ),
    );

    expect(status.reviewers[0]).toMatchObject({
      status: "timed_out",
      error: expect.stringContaining("abort unconfirmed"),
    });
    expect(status.reviewers[1]).toMatchObject({
      status: "cancelled",
      error: expect.stringContaining("could not be confirmed stopped"),
    });
    expect(client.session.promptAsync).toHaveBeenCalledTimes(1);
  });

  it("collects a completed reviewer before applying its deadline", async () => {
    let timestamp = 1_000;
    const { client, messages } = mockClient();
    client.session.abort.mockResolvedValue({ data: false });
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    messages.set("child-1", completed("finished before polling"));
    timestamp = 6_001;

    const finalized = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );

    expect(finalized.reviewers[0]).toMatchObject({
      status: "succeeded",
      output: "finished before polling",
    });
    expect(client.session.abort).not.toHaveBeenCalled();
  });

  it("retries an ambiguous dispatch with the same message ID", async () => {
    let timestamp = 1_000;
    const { client } = mockClient();
    client.session.promptAsync
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValue({ data: undefined });
    client.session.abort.mockRejectedValueOnce(new Error("abort unavailable"));
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    );
    expect(started.reviewers[0]).toMatchObject({
      status: "starting",
      error: expect.stringContaining("response lost"),
    });
    timestamp += 15_001;

    await tools.cross_review_status.execute({ runID: RUN_ID }, context());

    expect(client.session.promptAsync).toHaveBeenCalledTimes(2);
    const first =
      client.session.promptAsync.mock.calls.at(0)?.[0].body.messageID;
    const second =
      client.session.promptAsync.mock.calls.at(1)?.[0].body.messageID;
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  it("migrates legacy message IDs before reviewer redispatch", async () => {
    let timestamp = 1_000;
    const { client } = mockClient();
    const store = new MemoryRunStore();
    const tools = protocol(client, store, () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );

    const run = store.runs.get(RUN_ID);
    if (run === undefined) throw new Error("test run was not created");
    const reviewer = run.reviewers[0];
    if (reviewer === undefined)
      throw new Error("test reviewer was not created");
    reviewer.messageID = "00000000-0000-4000-8000-000000000002";
    timestamp += 15_001;

    await tools.cross_review_status.execute({ runID: RUN_ID }, context());

    expect(
      client.session.promptAsync.mock.calls.at(-1)?.[0].body.messageID,
    ).toBe("msg_00000000-0000-4000-8000-000000000002");
    expect(store.runs.get(RUN_ID)?.reviewers[0]?.messageID).toBe(
      "msg_00000000-0000-4000-8000-000000000002",
    );
  });

  it("times out an ambiguous dispatch instead of retrying forever", async () => {
    let timestamp = 1_000;
    const { client } = mockClient();
    client.session.promptAsync
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValue({ data: undefined });
    client.session.abort.mockRejectedValueOnce(new Error("abort unavailable"));
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
        reviewerTimeoutMs: 30_000,
      },
      context(),
    );
    // Redispatch within the grace window, then advance well past the original
    // deadline. The reviewer must time out rather than keep re-dispatching with
    // a fresh deadline each poll.
    timestamp += 15_001;
    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    const callsAfterRedispatch = client.session.promptAsync.mock.calls.length;
    expect(callsAfterRedispatch).toBe(2);
    timestamp += 100_000;
    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    const callsAfterDeadline = client.session.promptAsync.mock.calls.length;

    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true, timeoutAction: "abort" },
        context(),
      ),
    );
    expect(status.reviewers[0]).toMatchObject({
      status: "timed_out",
      error: expect.stringContaining("timed out"),
    });
    expect(callsAfterDeadline).toBe(callsAfterRedispatch);
  });

  it("collects a completed busy reviewer before timing it out", async () => {
    let timestamp = 1_000;
    const { client, statuses, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    statuses["child-1"] = { type: "busy" };
    messages.set("child-1", completed("output ready at deadline"));
    timestamp = 6_001;

    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, includeOutputs: true },
        context(),
      ),
    );

    expect(status.reviewers[0]).toMatchObject({
      status: "succeeded",
      output: "output ready at deadline",
    });
    expect(client.session.abort).not.toHaveBeenCalled();
  });

  it("finalizes terminal reviewers even when the status API fails", async () => {
    const { client, messages } = mockClient();
    client.session.status.mockRejectedValue(new Error("status unavailable"));
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );
    messages.set("child-1", completed("candidate despite status failure"));

    const finalized = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );

    expect(finalized).toMatchObject({
      phase: "completed",
      reviewers: [
        { status: "succeeded", output: "candidate despite status failure" },
      ],
    });
    expect(finalized.pollAfterMs).toBeUndefined();
  });

  it("isolates child message lookup failures from other reviewer progress", async () => {
    const { client, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 2,
        maxConcurrency: 2,
      },
      context(),
    );
    messages.set("child-2", completed("candidate"));
    client.session.messages.mockImplementation(async (input) =>
      input.path.id === "child-1"
        ? { error: { name: "NotFoundError" } }
        : { data: messages.get(input.path.id) ?? [] },
    );

    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true },
        context(),
      ),
    );

    expect(status.reviewers[0]).toMatchObject({
      status: "starting",
      error: expect.stringContaining("status unavailable"),
    });
    expect(status.reviewers[1].status).toBe("succeeded");
  });

  it("resumes a persisted run through a fresh protocol instance", async () => {
    const { client, messages } = mockClient();
    const store = new MemoryRunStore();
    await protocol(client, store).cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );
    messages.set("child-1", completed("resumed review"));

    const resumed = protocol(client, store);
    const status = output(
      await resumed.cross_review_status.execute(
        { runID: RUN_ID, includeOutputs: true },
        context(),
      ),
    );

    expect(status.reviewers[0]).toMatchObject({
      status: "succeeded",
      output: "resumed review",
    });
  });

  it("serializes concurrent polling without double-dispatching queued work", async () => {
    const { client, statuses, messages } = mockClient();
    const root = await mkdtemp(join(tmpdir(), "cross-review-protocol-"));
    const store = new FileCrossReviewRunStore(root, () => 1_000);
    const first = protocol(client, store);
    const second = protocol(client, store);
    await first.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 3,
        maxConcurrency: 2,
      },
      context(),
    );
    statuses["child-2"] = { type: "busy" };
    messages.set("child-1", completed("candidate"));

    await Promise.all([
      first.cross_review_status.execute({ runID: RUN_ID }, context()),
      second.cross_review_status.execute({ runID: RUN_ID }, context()),
    ]);

    expect(client.session.promptAsync).toHaveBeenCalledTimes(3);
    expect(
      client.session.promptAsync.mock.calls.filter(
        ([input]) => input.path.id === "child-3",
      ),
    ).toHaveLength(1);
  });

  it("cancels only an owned run and remains idempotent", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    const tools = protocol(client, store);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 2,
        maxConcurrency: 1,
      },
      context(),
    );

    await expect(
      tools.cross_review_cancel.execute({ runID: RUN_ID }, context("other")),
    ).rejects.toThrow("not owned by this session");
    const first = output(
      await tools.cross_review_cancel.execute({ runID: RUN_ID }, context()),
    );
    const second = output(
      await tools.cross_review_cancel.execute({ runID: RUN_ID }, context()),
    );

    expect(first.phase).toBe("cancelled");
    expect(first.reviewers.map((reviewer: any) => reviewer.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    expect(second).toEqual(first);
    expect(client.session.abort).toHaveBeenCalledTimes(1);
  });

  it("reports cancellation with a warning when child abort is unconfirmed", async () => {
    const { client } = mockClient();
    client.session.abort.mockResolvedValueOnce({ data: false });
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );

    const cancelled = output(
      await tools.cross_review_cancel.execute({ runID: RUN_ID }, context()),
    );
    expect(cancelled.phase).toBe("cancelled");
    expect(cancelled.reviewers[0]).toMatchObject({
      status: "cancelled",
      error: expect.stringContaining("abort unconfirmed"),
    });
  });

  it("finalizes successful reviewers for parent-session judging", async () => {
    const { client, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );
    messages.set("child-1", completed("candidate"));

    const finalized = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );

    expect(finalized).toMatchObject({
      phase: "completed",
      judge: {
        model: "parent-session",
        status: "pending-parent-consolidation",
      },
      reviewers: [{ status: "succeeded", output: "candidate" }],
    });
  });

  it("includes the config warning when an explicit judge fails", async () => {
    const { client, messages } = mockClient();
    const tools = protocol(
      client,
      new MemoryRunStore(),
      () => 1_000,
      globalFallbackConfig,
    );
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
      },
      context(),
    );
    messages.set("child-1", completed("candidate"));
    const judging = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );
    expect(judging.phase).toBe("judging");
    messages.set("child-2", failed("APIError", "judge unavailable"));

    const finalized = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );

    expect(finalized).toMatchObject({
      phase: "failed",
      status: "judge-failed",
      warning: GLOBAL_FALLBACK_WARNING,
    });
  });

  it("gathers context through the judge session before dispatching reviewers", async () => {
    const { client, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          reviewModels: ["a/one"],
          agents: 1,
          judgeModel: "b/judge",
        },
        context(),
      ),
    );

    expect(started.phase).toBe("gathering");
    expect(started.gatherer).toMatchObject({
      model: "b/judge",
      sessionID: "child-2",
      status: "starting",
    });
    expect(started.reviewers[0].status).toBe("queued");
    expect(client.session.create).toHaveBeenCalledTimes(2);
    expect(client.session.promptAsync).toHaveBeenCalledTimes(1);
    expect(client.session.promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { id: "child-2" },
        body: expect.objectContaining({
          model: { providerID: "b", modelID: "judge" },
        }),
      }),
    );
    expect(
      client.session.promptAsync.mock.calls.at(0)?.[0].body.parts[0].text,
    ).toContain("context gatherer");

    messages.set("child-2", completed("gathered diff"));
    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, includeOutputs: true },
        context(),
      ),
    );

    expect(status.phase).toBe("reviewing");
    expect(status.gatherer).toMatchObject({
      status: "succeeded",
      output: "gathered diff",
    });
    expect(status.reviewers[0].status).toBe("starting");
    const reviewerText =
      client.session.promptAsync.mock.calls.at(-1)?.[0].body.parts[0].text;
    expect(reviewerText).toContain("gathered diff");

    messages.set("child-1", completed("candidate"));
    const judging = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );
    expect(judging.phase).toBe("judging");
    expect(client.session.promptAsync.mock.calls.at(-1)?.[0].path.id).toBe(
      "child-2",
    );
    const judgeText =
      client.session.promptAsync.mock.calls.at(-1)?.[0].body.parts[0].text;
    expect(judgeText).toContain("Act as the read-only cross-review judge");
    expect(judgeText).not.toContain("gathered diff");
  });

  it("accepts parent-gathered context and skips the gathering phase", async () => {
    const { client, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "parent context",
          reviewModels: ["a/one"],
          agents: 1,
          judgeModel: "b/judge",
        },
        context(),
      ),
    );

    expect(started.phase).toBe("reviewing");
    expect(started.gatherer).toBeUndefined();
    expect(client.session.promptAsync).toHaveBeenCalledTimes(1);
    expect(
      client.session.promptAsync.mock.calls.at(0)?.[0].body.parts[0].text,
    ).toContain(".cross-review/summary.md");

    messages.set("child-1", completed("candidate"));
    const judging = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );
    expect(judging.phase).toBe("judging");
    const judgeText =
      client.session.promptAsync.mock.calls.at(-1)?.[0].body.parts[0].text;
    expect(judgeText).toContain(".cross-review/summary.md");
    expect(judgeText).not.toContain("parent context");
  });

  it("degrades to independent fetching when gathering fails", async () => {
    const { client, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
      },
      context(),
    );
    messages.set("child-2", failed("APIError", "gather unavailable"));

    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, includeOutputs: true },
        context(),
      ),
    );

    expect(status.phase).toBe("reviewing");
    expect(status.gatherer).toMatchObject({ status: "failed" });
    expect(status.reviewers[0].status).toBe("starting");
    const reviewerText =
      client.session.promptAsync.mock.calls.at(-1)?.[0].body.parts[0].text;
    expect(reviewerText).not.toContain("gather unavailable");

    messages.set("child-1", completed("candidate"));
    const judging = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );
    expect(judging.phase).toBe("judging");
  });

  it("times out a stuck gatherer and degrades to reviewing", async () => {
    let timestamp = 1_000;
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    timestamp = 6_001;

    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true, timeoutAction: "abort" },
        context(),
      ),
    );

    expect(status.phase).toBe("reviewing");
    expect(status.gatherer).toMatchObject({
      status: "timed_out",
      error: expect.stringContaining("timed out"),
    });
    expect(status.reviewers[0].status).toBe("starting");
    expect(client.session.abort).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: "child-2" } }),
    );
  });

  it("preserves an overdue gatherer and uses its eventual context", async () => {
    let timestamp = 1_000;
    const { client, statuses, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    statuses["child-2"] = { type: "busy" };
    timestamp = 6_001;

    const pending = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true },
        context(),
      ),
    );
    expect(pending.phase).toBe("gathering");
    expect(pending.gatherer.status).toBe("timeout_pending");
    expect(pending.actionRequired.sessions).toEqual([
      { role: "gatherer", model: "b/judge", sessionID: "child-2" },
    ]);
    expect(client.session.abort).not.toHaveBeenCalled();

    const preserved = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true, timeoutAction: "preserve" },
        context(),
      ),
    );
    expect(preserved.gatherer).toMatchObject({
      status: "running",
      timeoutExtensions: 1,
      deadlineAt: 11_001,
    });

    delete statuses["child-2"];
    messages.set("child-2", completed("late gathered context"));
    timestamp = 7_000;
    const reviewing = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, includeOutputs: true },
        context(),
      ),
    );
    expect(reviewing.phase).toBe("reviewing");
    expect(reviewing.gatherer).toMatchObject({
      status: "succeeded",
      output: "late gathered context",
    });
    expect(
      client.session.promptAsync.mock.calls.at(-1)?.[0].body.parts[0].text,
    ).toContain("late gathered context");
  });

  it("aborts a preserved gatherer early and degrades to reviewing", async () => {
    let timestamp = 1_000;
    const { client, statuses } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    statuses["child-2"] = { type: "busy" };
    timestamp = 6_001;

    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    await tools.cross_review_status.execute(
      { runID: RUN_ID, timeoutAction: "preserve" },
      context(),
    );

    // Still within the extended deadline (11_001): abort the preserved
    // gatherer instead of waiting for the new deadline.
    timestamp = 7_000;
    const aborted = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true, timeoutAction: "abort" },
        context(),
      ),
    );

    expect(aborted.phase).toBe("reviewing");
    expect(aborted.gatherer).toMatchObject({ status: "timed_out" });
    expect(aborted.reviewers[0].status).toBe("starting");
    expect(client.session.abort).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: "child-2" } }),
    );
  });

  it("degrades to reviewing when gatherer dispatch fails", async () => {
    const { client } = mockClient();
    client.session.promptAsync.mockRejectedValueOnce(
      new Error("gather dispatch lost"),
    );
    const tools = protocol(client, new MemoryRunStore());

    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          reviewModels: ["a/one"],
          agents: 1,
          judgeModel: "b/judge",
        },
        context(),
      ),
    );

    expect(started.phase).toBe("reviewing");
    expect(started.gatherer).toMatchObject({
      status: "failed",
      error: "gather dispatch lost",
    });
    expect(started.reviewers[0].status).toBe("starting");
    expect(client.session.promptAsync).toHaveBeenCalledTimes(2);
  });

  it("does not cancel a terminal gatherer", async () => {
    const { client, messages } = mockClient();
    const store = new MemoryRunStore();
    const tools = protocol(client, store);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
      },
      context(),
    );
    messages.set("child-2", completed("gathered context"));

    const progressed = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true },
        context(),
      ),
    );
    expect(progressed.gatherer).toMatchObject({
      status: "succeeded",
    });
    expect(store.runs.get(RUN_ID)?.gatherer?.output).toBe("gathered context");

    const cancelled = output(
      await tools.cross_review_cancel.execute({ runID: RUN_ID }, context()),
    );

    expect(cancelled.phase).toBe("cancelled");
    expect(cancelled.gatherer).toMatchObject({ status: "succeeded" });
    expect(store.runs.get(RUN_ID)?.gatherer?.output).toBe("gathered context");
    expect(store.runs.get(RUN_ID)?.gatherer?.error).toBeUndefined();
    expect(cancelled.reviewers[0].status).toBe("cancelled");
  });

  it("treats an empty context as not provided and still gathers", async () => {
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore());

    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "",
          reviewModels: ["a/one"],
          agents: 1,
          judgeModel: "b/judge",
        },
        context(),
      ),
    );

    expect(started.phase).toBe("gathering");
    expect(started.gatherer).toBeDefined();
    expect(
      client.session.promptAsync.mock.calls.at(0)?.[0].body.parts[0].text,
    ).toContain("context gatherer");
  });

  it("treats a whitespace-only context as not provided and still gathers", async () => {
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore());

    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "   ",
          reviewModels: ["a/one"],
          agents: 1,
          judgeModel: "b/judge",
        },
        context(),
      ),
    );

    expect(started.phase).toBe("gathering");
    expect(started.gatherer).toBeDefined();
    expect(
      client.session.promptAsync.mock.calls.at(0)?.[0].body.parts[0].text,
    ).toContain("context gatherer");
  });

  it("references a file instead of embedding large parent context", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    const midRange = `start-${"x".repeat(150_000)}-end`;
    const started = output(
      await protocol(client, store).cross_review_start.execute(
        {
          target: "HEAD",
          context: midRange,
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    );
    expect(started).not.toHaveProperty("warning");
    expect(store.runs.get(RUN_ID)).not.toHaveProperty("embedLimit");
    const reviewerText =
      client.session.promptAsync.mock.calls.at(0)?.[0].body.parts[0].text;
    expect(reviewerText).toContain(".cross-review/summary.md");
    expect(reviewerText).not.toContain("start-");
    expect(reviewerText).not.toContain("-end");
    expect(reviewerText).not.toContain("context truncated");
  });

  it("keeps a 100000-1000000 character gathered context in reviewer briefs", async () => {
    const { client, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
      },
      context(),
    );
    const midRange = `start-${"x".repeat(150_000)}-end`;
    messages.set("child-2", completed(midRange));

    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true },
        context(),
      ),
    );
    expect(status.phase).toBe("reviewing");
    expect(status).not.toHaveProperty("warning");
    const reviewerText =
      client.session.promptAsync.mock.calls.at(-1)?.[0].body.parts[0].text;
    expect(reviewerText).toContain("start-");
    expect(reviewerText).toContain("-end");
    expect(reviewerText).not.toContain("context truncated");
  });

  it("truncates an oversized gathered context in reviewer briefs", async () => {
    const { client, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
      },
      context(),
    );
    const oversized = `start-${"x".repeat(MAX_EMBEDDED_CONTEXT_LENGTH)}-end`;
    messages.set("child-2", completed(oversized));

    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true },
        context(),
      ),
    );
    expect(status.phase).toBe("reviewing");
    expect(status.warning).toBe(embeddedContextWarning(oversized));
    const reviewerText =
      client.session.promptAsync.mock.calls.at(-1)?.[0].body.parts[0].text;
    expect(reviewerText).toContain("start-");
    expect(reviewerText).toContain("[...context truncated");
    expect(reviewerText).not.toContain("-end");
  });

  it("does not truncate file-backed context beyond the embed limit", async () => {
    const { client } = mockClient();
    const oversized = `start-${"x".repeat(MAX_EMBEDDED_CONTEXT_LENGTH)}-end`;
    const started = output(
      await protocol(client, new MemoryRunStore()).cross_review_start.execute(
        {
          target: "HEAD",
          context: oversized,
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    );
    expect(started.warning).toBeUndefined();
    const reviewerText =
      client.session.promptAsync.mock.calls.at(0)?.[0].body.parts[0].text;
    expect(reviewerText).toContain(".cross-review/summary.md");
    expect(reviewerText).not.toContain("-end");
  });

  it("keeps parent context out of the reviewer context window", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    client.provider.list.mockResolvedValue({
      data: {
        all: [
          {
            id: "a",
            models: { one: { limit: { context: 128_000, output: 4_096 } } },
          },
          {
            id: "b",
            models: { judge: { limit: { context: 128_000, output: 4_096 } } },
          },
        ],
        connected: ["a", "b"],
      },
    });
    const oversized = `start-${"x".repeat(400_000)}-end`;
    const windowLimit = embedLimitForContextWindow(128_000);
    const started = output(
      await protocol(client, store).cross_review_start.execute(
        {
          target: "HEAD",
          context: oversized,
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    );
    expect(started.warning).toBeUndefined();
    expect(store.runs.get(RUN_ID)?.embedLimit).toBe(windowLimit);
    const reviewerText =
      client.session.promptAsync.mock.calls.at(0)?.[0].body.parts[0].text;
    expect(reviewerText).toContain(".cross-review/summary.md");
    expect(reviewerText).not.toContain("-end");
  });

  it("keeps CJK parent context file-backed without truncation warnings", async () => {
    const { client } = mockClient();
    client.provider.list.mockResolvedValue({
      data: {
        all: [
          {
            id: "a",
            models: { one: { limit: { context: 128_000, output: 4_096 } } },
          },
        ],
        connected: ["a"],
      },
    });
    const windowLimit = embedLimitForContextWindow(128_000);
    const oversized = `始${"中".repeat(150_000)}终`;
    const started = output(
      await protocol(client, new MemoryRunStore()).cross_review_start.execute(
        {
          target: "HEAD",
          context: oversized,
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    );
    expect(oversized.length).toBeLessThan(windowLimit);
    expect(started.warning).toBeUndefined();
    const reviewerText =
      client.session.promptAsync.mock.calls.at(0)?.[0].body.parts[0].text;
    expect(reviewerText).not.toContain("始");
    expect(reviewerText).toContain(".cross-review/summary.md");
    expect(reviewerText).not.toContain("终");
  });

  it("only reports the config fallback warning for file-backed context", async () => {
    const { client } = mockClient();
    const oversized = `start-${"x".repeat(MAX_EMBEDDED_CONTEXT_LENGTH)}-end`;
    const started = output(
      await protocol(
        client,
        new MemoryRunStore(),
        () => 1_000,
        globalFallbackConfig,
      ).cross_review_start.execute(
        {
          target: "HEAD",
          context: oversized,
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    );
    expect(started.warning).toBe(GLOBAL_FALLBACK_WARNING);
    const reviewerText =
      client.session.promptAsync.mock.calls.at(0)?.[0].body.parts[0].text;
    expect(reviewerText).toContain(".cross-review/summary.md");
    expect(reviewerText).not.toContain("-end");
  });

  it("rejects an empty context through the argument schema", async () => {
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    expect(tools.cross_review_start.args.context.safeParse("").success).toBe(
      false,
    );
  });

  it("cancels an active gatherer session", async () => {
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
      },
      context(),
    );

    const cancelled = output(
      await tools.cross_review_cancel.execute({ runID: RUN_ID }, context()),
    );

    expect(cancelled.phase).toBe("cancelled");
    expect(cancelled.gatherer).toMatchObject({ status: "cancelled" });
    expect(client.session.abort).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: "child-2" } }),
    );
  });

  it("does not mistake the gatherer response for the judge outcome", async () => {
    const { client, messages } = mockClient();
    const store = new MemoryRunStore();
    const tools = protocol(client, store);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
      },
      context(),
    );
    const run = store.runs.get(RUN_ID);
    if (
      run === undefined ||
      run.gatherer === undefined ||
      run.judge === undefined
    )
      throw new Error("test run was not created");
    messages.set("child-2", [
      userMessage(run.gatherer.messageID),
      assistantMessage(run.gatherer.messageID, "gathered diff"),
    ]);

    let status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, includeOutputs: true },
        context(),
      ),
    );
    expect(status.phase).toBe("reviewing");
    expect(status.gatherer).toMatchObject({
      status: "succeeded",
      output: "gathered diff",
    });

    messages.set("child-1", completed("candidate"));
    const judging = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );
    expect(judging.phase).toBe("judging");

    // The judge has not responded yet: the gatherer's assistant message must
    // not resolve the judge outcome. Poll status — finalize rejects while
    // the judge is still active.
    status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true },
        context(),
      ),
    );
    expect(status.phase).toBe("judging");
    expect(status.judge.status).toBe("starting");

    // The judge response arrives, linked to its own user message.
    const judgeMessages = messages.get("child-2");
    if (judgeMessages === undefined) throw new Error("missing judge messages");
    judgeMessages.push(
      assistantMessage(run.judge.messageID, "verified finding", 20),
    );
    const finalized = output(
      await tools.cross_review_finalize.execute(
        { runID: RUN_ID, includeOutputs: true },
        context(),
      ),
    );
    expect(finalized.phase).toBe("completed");
    expect(finalized.judge).toMatchObject({
      status: "succeeded",
      output: "verified finding",
    });
    expect(finalized.reviewers[0]).toMatchObject({
      status: "succeeded",
      output: "candidate",
    });
  });

  it("runs an explicit judge in a second asynchronous phase exactly once", async () => {
    const { client, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
      },
      context(),
    );
    expect(client.session.promptAsync).toHaveBeenCalledTimes(1);
    messages.set("child-2", completed("gathered context"));

    const progressed = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true },
        context(),
      ),
    );
    expect(progressed.phase).toBe("reviewing");
    expect(client.session.promptAsync).toHaveBeenCalledTimes(2);
    messages.set("child-1", completed("candidate"));

    const judging = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );
    expect(judging).toMatchObject({
      phase: "judging",
      judge: { model: "b/judge", sessionID: "child-2", status: "starting" },
    });
    expect(client.session.create).toHaveBeenCalledTimes(2);
    expect(client.session.promptAsync).toHaveBeenCalledTimes(3);
    expect(
      client.session.promptAsync.mock.calls.every(([input]) =>
        /^msg_[0-9a-f-]+$/.test(input.body.messageID),
      ),
    ).toBe(true);
    messages.set("child-2", completed("verified finding"));

    const finalized = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );
    const repeated = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );

    expect(finalized).toMatchObject({
      phase: "completed",
      judge: { status: "succeeded", output: "verified finding" },
    });
    expect(repeated).toEqual(finalized);
    expect(client.session.create).toHaveBeenCalledTimes(2);
    expect(client.session.promptAsync).toHaveBeenCalledTimes(3);
  });

  it("preserves an overdue judge and later finalizes its output", async () => {
    let timestamp = 1_000;
    const { client, statuses, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "shared context",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    messages.set("child-1", completed("candidate"));
    await tools.cross_review_finalize.execute({ runID: RUN_ID }, context());
    statuses["child-2"] = { type: "busy" };
    timestamp = 6_001;

    const pending = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true },
        context(),
      ),
    );
    expect(pending.phase).toBe("judging");
    expect(pending.judge.status).toBe("timeout_pending");
    expect(pending.actionRequired.sessions).toEqual([
      { role: "judge", model: "b/judge", sessionID: "child-2" },
    ]);

    await tools.cross_review_status.execute(
      { runID: RUN_ID, timeoutAction: "preserve" },
      context(),
    );
    expect(client.session.abort).not.toHaveBeenCalled();

    delete statuses["child-2"];
    messages.set("child-2", completed("late verified finding"));
    timestamp = 7_000;
    const finalized = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );
    expect(finalized).toMatchObject({
      phase: "completed",
      judge: {
        status: "succeeded",
        output: "late verified finding",
        timeoutExtensions: 1,
      },
    });
  });

  it("aborts a preserved judge early within its extension", async () => {
    let timestamp = 1_000;
    const { client, statuses, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "shared context",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    messages.set("child-1", completed("candidate"));
    await tools.cross_review_finalize.execute({ runID: RUN_ID }, context());
    statuses["child-2"] = { type: "busy" };
    timestamp = 6_001;

    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    await tools.cross_review_status.execute(
      { runID: RUN_ID, timeoutAction: "preserve" },
      context(),
    );

    // Still within the extended deadline (11_001): an explicit abort must
    // terminate the preserved judge instead of being silently ignored.
    timestamp = 7_000;
    const aborted = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true, timeoutAction: "abort" },
        context(),
      ),
    );

    expect(aborted.phase).toBe("judging");
    expect(aborted.judge).toMatchObject({ status: "timed_out" });
    expect(client.session.abort).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: "child-2" } }),
    );
  });

  it("migrates legacy message IDs before judge dispatch", async () => {
    const { client, messages } = mockClient();
    const store = new MemoryRunStore();
    const tools = protocol(client, store);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
      },
      context(),
    );
    const run = store.runs.get(RUN_ID);
    if (run === undefined || run.judge === undefined)
      throw new Error("test judge run was not created");
    run.judge.messageID = "00000000-0000-4000-8000-000000000003";
    messages.set("child-2", completed("gathered context"));
    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    messages.set("child-1", completed("candidate"));

    await tools.cross_review_finalize.execute({ runID: RUN_ID }, context());

    expect(
      client.session.promptAsync.mock.calls.at(-1)?.[0].body.messageID,
    ).toBe("msg_00000000-0000-4000-8000-000000000003");
    expect(store.runs.get(RUN_ID)?.judge?.messageID).toBe(
      "msg_00000000-0000-4000-8000-000000000003",
    );
  });

  it("preserves async prompt validation errors", async () => {
    const { client } = mockClient();
    client.session.promptAsync.mockResolvedValueOnce({
      error: {
        name: "BadRequestError",
        data: { message: "Invalid message ID" },
      },
    });
    const tools = protocol(client, new MemoryRunStore());

    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    );

    expect(started.reviewers[0]).toMatchObject({
      status: "failed",
      error: "Reviewer 1 prompt failed: BadRequestError: Invalid message ID",
    });
  });

  it("reports quorum failure after all reviewers become terminal", async () => {
    const { client, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 3,
        maxConcurrency: 3,
      },
      context(),
    );
    messages.set("child-1", completed("candidate"));
    messages.set("child-2", failed("APIError", "unavailable"));
    messages.set("child-3", failed("ProviderAuthError", "denied"));

    const finalized = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );

    expect(finalized).toMatchObject({
      phase: "quorum-not-met",
      status: "quorum-not-met",
      quorum: 2,
    });
    expect(finalized.reviewers.map((reviewer: any) => reviewer.status)).toEqual(
      ["succeeded", "failed", "failed"],
    );
  });

  it("rejects cross_review_start from child sessions with a parentID", async () => {
    const { client } = mockClient();
    client.session.get = vi.fn().mockResolvedValue({
      data: { id: "child-session", parentID: "root-parent-session" },
    });
    const tools = protocol(client, new MemoryRunStore());

    await expect(
      tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context("child-session"),
      ),
    ).rejects.toThrow(
      "cross_review_start can only be invoked from primary sessions",
    );
    expect(client.session.create).not.toHaveBeenCalled();
  });

  it("rejects cross_review_start when session inspection is unavailable", async () => {
    const { client } = mockClient();
    (client.session as { get?: unknown }).get = undefined;
    const tools = protocol(client, new MemoryRunStore());

    await expect(
      tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    ).rejects.toThrow(
      "cross_review_start can only be invoked from primary sessions: session inspection is unavailable",
    );
    expect(client.session.create).not.toHaveBeenCalled();
  });

  it("attaches the underlying session inspection error", async () => {
    const { client } = mockClient();
    client.session.get = vi.fn().mockResolvedValue({
      error: { name: "APIError", data: { message: "unavailable" } },
    });
    const tools = protocol(client, new MemoryRunStore());

    await expect(
      tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    ).rejects.toThrow("Session inspection failed: unavailable");
    expect(client.session.create).not.toHaveBeenCalled();
  });

  it("allows cross_review_start from primary sessions without a parentID", async () => {
    const { client } = mockClient();
    client.session.get = vi.fn().mockImplementation(async (input) => ({
      data: { id: input.path.id, directory: input.query?.directory },
    }));
    const tools = protocol(client, new MemoryRunStore());

    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context("primary-session"),
      ),
    );
    expect(started.runID).toBe(RUN_ID);
    expect(client.session.get).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { id: "primary-session" },
        query: { directory: "/repo" },
      }),
    );
  });

  it.each([true, false])(
    "denies non-PR starts before parent snapshots or gathering (parent context: %s)",
    async (hasContext) => {
      const { client } = mockClient();
      const store = new MemoryRunStore();
      const persist = vi.spyOn(store, "create");
      const createParentSnapshot = vi.fn();
      const createRunID = vi.fn();
      const tools = createCrossReviewProtocolTools(client, {
        store,
        loadConfig: loadedConfig,
        canonicalize: async (directory) => directory,
        classifyTarget: async () => ({ kind: "legacy" }),
        createParentSnapshot,
        createRunID,
      });
      const ask = vi.fn(() => Effect.die(new Error("Permission denied")));
      await expect(
        tools.cross_review_start.execute(
          {
            target: "HEAD",
            reviewModels: ["a/one"],
            ...(hasContext
              ? { context: "already gathered" }
              : { judgeModel: "b/judge" }),
          },
          { ...context(), ask },
        ),
      ).rejects.toThrow("Permission denied");
      expect(ask).toHaveBeenCalledOnce();
      expect(createRunID).not.toHaveBeenCalled();
      expect(createParentSnapshot).not.toHaveBeenCalled();
      expect(persist).not.toHaveBeenCalled();
      expect(store.cleanupExpiredRuns).not.toHaveBeenCalled();
      expect(client.session.create).not.toHaveBeenCalled();
      expect(client.session.promptAsync).not.toHaveBeenCalled();
    },
  );

  describe("waitMs long polling in cross_review_status", () => {
    it("returns immediately without waiting when waitMs is 0", async () => {
      const { client, statuses } = mockClient();
      let slept = false;
      const sleepMock = vi.fn().mockImplementation(async () => {
        slept = true;
      });
      const tools = protocol(
        client,
        new MemoryRunStore(),
        () => 1_000,
        loadedConfig,
        30_000, // defaultWaitMs is 30s
        sleepMock,
      );
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      );
      statuses["child-1"] = { type: "busy" };

      const status = output(
        await tools.cross_review_status.execute(
          { runID: RUN_ID, waitMs: 0 },
          context(),
        ),
      );
      expect(status.counts).toEqual({ running: 1 });
      expect(sleepMock).not.toHaveBeenCalled();
      expect(slept).toBe(false);
    });

    it("returns immediately without waiting when run is already terminal or readyToFinalize", async () => {
      const { client, messages } = mockClient();
      const sleepMock = vi.fn();
      const tools = protocol(
        client,
        new MemoryRunStore(),
        () => 1_000,
        loadedConfig,
        30_000,
        sleepMock,
      );
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      );
      messages.set("child-1", completed("done"));

      const status = output(
        await tools.cross_review_status.execute(
          { runID: RUN_ID, waitMs: 30_000 },
          context(),
        ),
      );
      expect(status.readyToFinalize).toBe(true);
      expect(status.counts).toEqual({ succeeded: 1 });
      expect(sleepMock).not.toHaveBeenCalled();
    });

    it("wakes up early as soon as a reviewer changes state", async () => {
      const { client, statuses, messages } = mockClient();
      let currentTime = 1_000;
      let sleepCallCount = 0;
      const sleepMock = vi.fn().mockImplementation(async (ms: number) => {
        sleepCallCount++;
        currentTime += ms;
        if (sleepCallCount === 2) {
          // On second sleep tick, reviewer finishes: session is no longer busy, and assistant completed message arrives
          delete statuses["child-1"];
          messages.set("child-1", completed("finished review"));
        }
      });
      const tools = protocol(
        client,
        new MemoryRunStore(),
        () => currentTime,
        loadedConfig,
        30_000,
        sleepMock,
      );
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      );
      statuses["child-1"] = { type: "busy" };

      const status = output(
        await tools.cross_review_status.execute(
          { runID: RUN_ID, waitMs: 30_000 },
          context(),
        ),
      );
      expect(sleepCallCount).toBe(2);
      expect(status.counts).toEqual({ succeeded: 1 });
      expect(status.readyToFinalize).toBe(true);
    });

    it("applies timeoutAction to timeouts that arise while waiting", async () => {
      const { client } = mockClient();
      let currentTime = 1_000;
      const sleepMock = vi.fn().mockImplementation(async (ms: number) => {
        currentTime += ms;
      });
      const tools = protocol(
        client,
        new MemoryRunStore(),
        () => currentTime,
        loadedConfig,
        30_000,
        sleepMock,
      );
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 2,
          maxConcurrency: 1,
          reviewerTimeoutMs: 5_000,
        },
        context(),
      );

      currentTime = 6_001;
      const pending = output(
        await tools.cross_review_status.execute(
          { runID: RUN_ID, waitMs: 0 },
          context(),
        ),
      );
      expect(pending.actionRequired).toBeDefined();

      const status = output(
        await tools.cross_review_status.execute(
          {
            runID: RUN_ID,
            detail: true,
            waitMs: 10_000,
            timeoutAction: "abort",
          },
          context(),
        ),
      );

      // Aborting the pending reviewer dispatches the queued one; that
      // session's deadline also elapses inside waitMs and must abort.
      expect(status.reviewers.map((reviewer: any) => reviewer.status)).toEqual([
        "timed_out",
        "timed_out",
      ]);
      expect(client.session.abort).toHaveBeenCalledWith(
        expect.objectContaining({ path: { id: "child-1" } }),
      );
      expect(client.session.abort).toHaveBeenCalledWith(
        expect.objectContaining({ path: { id: "child-2" } }),
      );
      expect(sleepMock).toHaveBeenCalled();
    });

    it("exits and returns status when waitMs timeout expires without state change", async () => {
      const { client, statuses } = mockClient();
      let currentTime = 1_000;
      const sleepMock = vi.fn().mockImplementation(async (ms: number) => {
        currentTime += ms;
      });
      const tools = protocol(
        client,
        new MemoryRunStore(),
        () => currentTime,
        loadedConfig,
        0,
        sleepMock,
      );
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      );
      statuses["child-1"] = { type: "busy" };

      const status = output(
        await tools.cross_review_status.execute(
          { runID: RUN_ID, waitMs: 9_000 },
          context(),
        ),
      );
      expect(status.counts).toEqual({ running: 1 });
      expect(sleepMock).toHaveBeenCalledTimes(3); // 3_000 * 3 = 9_000
    });

    it("aborts promptly when context.abort fires during wait", async () => {
      const { client, statuses } = mockClient();
      const abort = new AbortController();
      let currentTime = 1_000;
      const sleepMock = vi.fn().mockImplementation(async (ms: number) => {
        currentTime += ms;
        abort.abort();
      });
      const tools = protocol(
        client,
        new MemoryRunStore(),
        () => currentTime,
        loadedConfig,
        0,
        sleepMock,
      );
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      );
      statuses["child-1"] = { type: "busy" };

      await expect(
        tools.cross_review_status.execute(
          { runID: RUN_ID, waitMs: 30_000 },
          context("parent", abort),
        ),
      ).rejects.toThrow("Cross-review cancelled");
    });

    it("releases lock between sleep ticks so cancel can execute", async () => {
      const { client, statuses } = mockClient();
      const root = await mkdtemp(join(tmpdir(), "cross-review-wait-lock-"));
      const store = new FileCrossReviewRunStore(root, () => 1_000);
      let currentTime = 1_000;
      let tick = 0;
      const sleepMock = vi.fn().mockImplementation(async (ms: number) => {
        tick++;
        currentTime += ms;
        if (tick === 1) {
          // Concurrent cancel while status is waiting in sleep!
          const cancelProtocol = protocol(
            client,
            store,
            () => currentTime,
            loadedConfig,
            0,
          );
          await cancelProtocol.cross_review_cancel.execute(
            { runID: RUN_ID },
            context(),
          );
        }
      });

      const statusProtocol = protocol(
        client,
        store,
        () => currentTime,
        loadedConfig,
        0,
        sleepMock,
      );
      await statusProtocol.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      );
      statuses["child-1"] = { type: "busy" };

      const status = output(
        await statusProtocol.cross_review_status.execute(
          { runID: RUN_ID, waitMs: 30_000 },
          context(),
        ),
      );
      expect(status.phase).toBe("cancelled");
      expect(status.counts).toEqual({ cancelled: 1 });
    });

    it("does not apply a stray timeoutAction to timeouts that arise while waiting", async () => {
      const { client } = mockClient();
      let currentTime = 1_000;
      const sleepMock = vi.fn().mockImplementation(async (ms: number) => {
        currentTime += ms;
      });
      const tools = protocol(
        client,
        new MemoryRunStore(),
        () => currentTime,
        loadedConfig,
        30_000,
        sleepMock,
      );
      await tools.cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
          reviewerTimeoutMs: 5_000,
        },
        context(),
      );

      const status = output(
        await tools.cross_review_status.execute(
          {
            runID: RUN_ID,
            detail: true,
            waitMs: 10_000,
            timeoutAction: "preserve",
          },
          context(),
        ),
      );

      expect(status.warning).toBe(STRAY_TIMEOUT_ACTION_WARNING);
      expect(status.reviewers[0]).toMatchObject({
        status: "timeout_pending",
      });
      expect(status.reviewers[0].timeoutExtensions).toBeUndefined();
      expect(status.actionRequired).toBeDefined();
    });
  });
});

describe("parent-session protocol defenses", () => {
  it("describes optional overrides as omit-to-use-defaults", () => {
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    expect(tools.cross_review_start.args.reviewModels.description).toMatch(
      /omit/i,
    );
    expect(tools.cross_review_start.args.agents.description).toMatch(/omit/i);
    expect(tools.cross_review_start.args.maxConcurrency.description).toMatch(
      /omit/i,
    );
    expect(tools.cross_review_status.args.timeoutAction.description).toMatch(
      /actionRequired/,
    );
    expect(tools.cross_review_finalize.description).toMatch(/readyToFinalize/);
  });

  it("rejects a non-PR start that has no judgeModel and no context", async () => {
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    const ask = vi.fn(() => Effect.void);
    await expect(
      tools.cross_review_start.execute(
        { target: "HEAD", reviewModels: ["a/one"], agents: 1 },
        { ...context(), ask },
      ),
    ).rejects.toThrow(
      `${MISSING_PARENT_CONTEXT_ERROR}. Target "HEAD" was not recognized as a pull request`,
    );
    await expect(
      tools.cross_review_start.execute(
        { target: "pr-123", reviewModels: ["a/one"], agents: 1 },
        { ...context(), ask },
      ),
    ).rejects.toThrow("accepted PR forms are a `/pull/<n>` URL");
    expect(ask).not.toHaveBeenCalled();
    expect(client.session.create).not.toHaveBeenCalled();
  });

  it("rejects a missing-context start before applying a config fallback warning", async () => {
    const { client } = mockClient();
    const ask = vi.fn(() => Effect.void);
    await expect(
      protocol(
        client,
        new MemoryRunStore(),
        () => 1_000,
        globalFallbackConfig,
      ).cross_review_start.execute(
        { target: "HEAD", reviewModels: ["a/one"], agents: 1 },
        { ...context(), ask },
      ),
    ).rejects.toThrow(MISSING_PARENT_CONTEXT_ERROR);
    expect(ask).not.toHaveBeenCalled();
    expect(client.session.create).not.toHaveBeenCalled();
  });

  it("rejects an unclassifiable target before the permission prompt", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    const persist = vi.spyOn(store, "create");
    const ask = vi.fn(() => Effect.void);
    const tools = createCrossReviewProtocolTools(client, {
      store,
      loadConfig: loadedConfig,
      classifyTarget: async () => ({
        kind: "error",
        message: "Cannot classify cross-review target",
      }),
    });
    await expect(
      tools.cross_review_start.execute(
        {
          target: "42",
          reviewModels: ["a/one"],
          agents: 1,
          judgeModel: "b/judge",
        },
        { ...context(), ask },
      ),
    ).rejects.toThrow("Cannot classify cross-review target");
    expect(ask).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(client.session.create).not.toHaveBeenCalled();
  });

  it("does not warn about missing context when the parent supplied it", async () => {
    const { client } = mockClient();
    const started = output(
      await protocol(client, new MemoryRunStore()).cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    );
    expect(started).not.toHaveProperty("warning");
  });

  it("does not warn about missing context when a judge will gather", async () => {
    const { client } = mockClient();
    const started = output(
      await protocol(client, new MemoryRunStore()).cross_review_start.execute(
        {
          target: "HEAD",
          reviewModels: ["a/one"],
          agents: 1,
          judgeModel: "b/judge",
        },
        context(),
      ),
    );
    expect(started).not.toHaveProperty("warning");
    expect(started.phase).toBe("gathering");
  });

  it("ignores timeoutAction when no timeout is pending", async () => {
    const { client, statuses } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );
    statuses["child-1"] = { type: "busy" };

    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, timeoutAction: "preserve" },
        context(),
      ),
    );
    expect(status.warning).toBe(STRAY_TIMEOUT_ACTION_WARNING);
    expect(status.summary).toContain("timeoutAction ignored");
    expect(status).not.toHaveProperty("actionRequired");
    expect(status.counts).toEqual({ running: 1 });
  });

  it("rejects finalize while reviewers are still active", async () => {
    const { client, statuses } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );
    statuses["child-1"] = { type: "busy" };

    await expect(
      tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    ).rejects.toThrow(
      "Cannot finalize cross-review: reviewers are still active",
    );
  });

  it("rejects finalize while gathering", async () => {
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
      },
      context(),
    );

    await expect(
      tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    ).rejects.toThrow(
      "Cannot finalize cross-review: gathering is still active",
    );
  });

  it("rejects finalize while the explicit judge is still active", async () => {
    const { client, messages, statuses } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "shared",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
      },
      context(),
    );
    messages.set("child-1", completed("candidate"));
    const judging = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );
    expect(judging.phase).toBe("judging");
    expect(judging.readyToFinalize).toBe(false);
    statuses["child-2"] = { type: "busy" };

    await expect(
      tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    ).rejects.toThrow("Cannot finalize cross-review: judge is still active");
  });

  it("sets readyToFinalize after the explicit judge is terminal", async () => {
    const { client, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "shared",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
      },
      context(),
    );
    messages.set("child-1", completed("candidate"));
    await tools.cross_review_finalize.execute({ runID: RUN_ID }, context());
    messages.set("child-2", completed("verified"));

    const status = output(
      await tools.cross_review_status.execute({ runID: RUN_ID }, context()),
    );
    expect(status.phase).toBe("judging");
    expect(status.readyToFinalize).toBe(true);
  });

  it("rejects finalize while a reviewer timeout is pending", async () => {
    let timestamp = 1_000;
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    timestamp = 6_001;

    await expect(
      tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    ).rejects.toThrow("timeoutAction");
  });

  it("rejects finalize while a gatherer timeout is pending", async () => {
    let timestamp = 1_000;
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    timestamp = 6_001;

    await expect(
      tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    ).rejects.toThrow("timeoutAction");
  });

  it("rejects finalize while a judge timeout is pending", async () => {
    let timestamp = 1_000;
    const { client, statuses, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "shared",
        reviewModels: ["a/one"],
        agents: 1,
        judgeModel: "b/judge",
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    messages.set("child-1", completed("candidate"));
    await tools.cross_review_finalize.execute({ runID: RUN_ID }, context());
    statuses["child-2"] = { type: "busy" };
    timestamp = 6_001;

    await expect(
      tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    ).rejects.toThrow("timeoutAction");
  });

  it("ignores stray abort after a preserved session has finished", async () => {
    let timestamp = 1_000;
    const { client, statuses, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    statuses["child-1"] = { type: "busy" };
    timestamp = 6_001;
    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    await tools.cross_review_status.execute(
      { runID: RUN_ID, timeoutAction: "preserve" },
      context(),
    );
    delete statuses["child-1"];
    messages.set("child-1", completed("late review"));
    timestamp = 7_000;
    await tools.cross_review_status.execute({ runID: RUN_ID }, context());

    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, timeoutAction: "abort" },
        context(),
      ),
    );
    expect(status.warning).toBe(STRAY_TIMEOUT_ACTION_WARNING);
    expect(status.counts).toEqual({ succeeded: 1 });
  });

  it("accepts abort for an active preserved session without a stray warning", async () => {
    let timestamp = 1_000;
    const { client, statuses } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    statuses["child-1"] = { type: "busy" };
    timestamp = 6_001;
    await tools.cross_review_status.execute({ runID: RUN_ID }, context());
    await tools.cross_review_status.execute(
      { runID: RUN_ID, timeoutAction: "preserve" },
      context(),
    );

    timestamp = 7_000;
    const aborted = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, detail: true, timeoutAction: "abort" },
        context(),
      ),
    );
    expect(aborted).not.toHaveProperty("warning");
    expect(aborted.reviewers[0].status).toBe("timed_out");
  });

  it("applies timeoutAction when a deadline expires before the next poll", async () => {
    let timestamp = 1_000;
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore(), () => timestamp);
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
        reviewerTimeoutMs: 5_000,
      },
      context(),
    );
    timestamp = 6_001;

    const status = output(
      await tools.cross_review_status.execute(
        {
          runID: RUN_ID,
          detail: true,
          waitMs: 0,
          timeoutAction: "abort",
        },
        context(),
      ),
    );

    expect(status).not.toHaveProperty("warning");
    expect(status).not.toHaveProperty("actionRequired");
    expect(status.reviewers[0].status).toBe("timed_out");
  });

  it("sets readyToFinalize after a terminal phase", async () => {
    const { client, messages } = mockClient();
    const tools = protocol(client, new MemoryRunStore());
    await tools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );
    messages.set("child-1", completed("candidate"));
    await tools.cross_review_finalize.execute({ runID: RUN_ID }, context());

    const completedStatus = output(
      await tools.cross_review_status.execute({ runID: RUN_ID }, context()),
    );
    expect(completedStatus.phase).toBe("completed");
    expect(completedStatus.readyToFinalize).toBe(true);

    const { client: cancelClient } = mockClient();
    const cancelTools = protocol(cancelClient, new MemoryRunStore());
    await cancelTools.cross_review_start.execute(
      {
        target: "HEAD",
        context: "already gathered",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );
    const cancelled = output(
      await cancelTools.cross_review_cancel.execute(
        { runID: RUN_ID },
        context(),
      ),
    );
    expect(cancelled.phase).toBe("cancelled");
    expect(cancelled.readyToFinalize).toBe(true);
  });

  it("rejects a non-PR start that has whitespace-only context and no judge", async () => {
    const { client } = mockClient();
    const ask = vi.fn(() => Effect.void);
    await expect(
      protocol(client, new MemoryRunStore()).cross_review_start.execute(
        {
          target: "HEAD",
          context: "   ",
          reviewModels: ["a/one"],
          agents: 1,
        },
        { ...context(), ask },
      ),
    ).rejects.toThrow(MISSING_PARENT_CONTEXT_ERROR);
    expect(ask).not.toHaveBeenCalled();
    expect(client.session.create).not.toHaveBeenCalled();
  });
});

describe("cross_review_config preview", () => {
  function previewConfig(): Promise<LoadedCrossReviewConfig> {
    return Promise.resolve({
      config: {
        reviewers: [{ model: "a/one", focus: "security" }, { model: "a/two" }],
        judgeModel: "b/judge",
        maxConcurrency: 2,
        reviewerTimeoutMs: 900_000,
      },
      sources: { project: "loaded", global: "absent" },
      projectPath: "/repo/.opencode/cross-review.json",
      globalPath: "/home/.config/opencode/cross-review.json",
    });
  }

  function globalPreviewConfig(): Promise<LoadedCrossReviewConfig> {
    return Promise.resolve({
      config: { reviewModels: ["a/one"] },
      sources: { project: "absent", global: "loaded" },
      projectPath: "/repo/.opencode/cross-review.json",
      globalPath: "/home/.config/opencode/cross-review.json",
    });
  }

  it("previews the resolved config without creating sessions", async () => {
    const { client } = mockClient();
    const tools = protocol(
      client,
      new MemoryRunStore(),
      () => 1_000,
      previewConfig,
    );

    const previewed = await tools.cross_review_config.execute(
      { target: "HEAD" },
      context(),
    );
    const preview = output(previewed);

    expect(preview.config).toEqual(PROJECT_CONFIG_BLOCK);
    expect(preview).not.toHaveProperty("warning");
    expect(preview.reviewers).toEqual([
      { reviewer: 1, model: "a/one", focus: "security" },
      { reviewer: 2, model: "a/two" },
    ]);
    expect(preview.quorum).toBe(2);
    expect(preview.judge).toEqual({ model: "b/judge" });
    expect(preview.maxConcurrency).toBe(2);
    expect(preview.reviewerTimeoutMs).toBe(900_000);
    expect(
      (previewed as { metadata: Record<string, unknown> }).metadata,
    ).toMatchObject({
      configSources: PROJECT_CONFIG_BLOCK.sources,
      projectConfigPath: PROJECT_CONFIG_BLOCK.projectConfigPath,
      globalConfigPath: PROJECT_CONFIG_BLOCK.globalConfigPath,
    });
    expect(client.session.create).not.toHaveBeenCalled();
    expect(client.provider.list).toHaveBeenCalled();
  });

  it("echoes the global fallback warning with parent-session judging", async () => {
    const { client } = mockClient();
    const tools = protocol(
      client,
      new MemoryRunStore(),
      () => 1_000,
      globalPreviewConfig,
    );

    const preview = output(
      await tools.cross_review_config.execute({ target: "HEAD" }, context()),
    );

    expect(preview.config).toEqual({
      sources: { project: "absent", global: "loaded" },
      projectConfigPath: "/repo/.opencode/cross-review.json",
      globalConfigPath: "/home/.config/opencode/cross-review.json",
    });
    expect(preview.warning).toBe(GLOBAL_FALLBACK_WARNING);
    expect(preview.reviewers).toHaveLength(3);
    expect(
      preview.reviewers.every((reviewer: any) => reviewer.model === "a/one"),
    ).toBe(true);
    expect(preview.quorum).toBe(2);
    expect(preview.judge).toEqual({ model: "parent-session" });
    expect(preview.maxConcurrency).toBe(3);
    expect(preview.reviewerTimeoutMs).toBe(600_000);
    expect(client.session.create).not.toHaveBeenCalled();
  });

  it("applies explicit overrides in preview without persisting a run", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    const tools = protocol(client, store, () => 1_000, previewConfig);

    const preview = output(
      await tools.cross_review_config.execute(
        {
          target: "HEAD",
          reviewModels: ["a/one"],
          agents: 1,
          focus: "override focus",
        },
        context(),
      ),
    );

    expect(preview.reviewers).toEqual([
      { reviewer: 1, model: "a/one", focus: "override focus" },
    ]);
    expect(preview.quorum).toBe(1);
    expect(store.runs.size).toBe(0);
    expect(client.session.create).not.toHaveBeenCalled();
  });

  it("matches start resolution for the same inputs", async () => {
    const { client: previewClient } = mockClient();
    const preview = output(
      await protocol(
        previewClient,
        new MemoryRunStore(),
        () => 1_000,
        previewConfig,
      ).cross_review_config.execute({ target: "HEAD" }, context()),
    );

    const { client } = mockClient();
    const started = output(
      await protocol(
        client,
        new MemoryRunStore(),
        () => 1_000,
        previewConfig,
      ).cross_review_start.execute(
        {
          target: "HEAD",
          context: "already gathered",
          reviewModels: ["a/one", "a/two"],
          agents: 2,
        },
        context(),
      ),
    );
    const { client: reClient } = mockClient();
    const rePreview = output(
      await protocol(
        reClient,
        new MemoryRunStore(),
        () => 1_000,
        previewConfig,
      ).cross_review_config.execute(
        { target: "HEAD", reviewModels: ["a/one", "a/two"], agents: 2 },
        context(),
      ),
    );

    expect(preview.reviewers).toEqual([
      { reviewer: 1, model: "a/one", focus: "security" },
      { reviewer: 2, model: "a/two" },
    ]);
    expect(rePreview.reviewers.map((reviewer: any) => reviewer.model)).toEqual(
      started.reviewers.map((reviewer: any) => reviewer.model),
    );
    expect(rePreview.quorum).toBe(started.quorum);
  });

  it("rejects preview without any configured or explicit reviewers", async () => {
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore());

    await expect(
      tools.cross_review_config.execute({ target: "HEAD" }, context()),
    ).rejects.toThrow("No review models configured");
    expect(client.session.create).not.toHaveBeenCalled();
  });

  it("rejects out-of-range preview overrides before provider discovery", async () => {
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore());

    await expect(
      tools.cross_review_config.execute(
        { target: "HEAD", agents: 9 },
        context(),
      ),
    ).rejects.toThrow("`agents` must be an integer from 1 to 8");
    await expect(
      tools.cross_review_config.execute(
        { target: "HEAD", reviewModels: ["a/one"], reviewerTimeoutMs: 1 },
        context(),
      ),
    ).rejects.toThrow(
      "`reviewerTimeoutMs` must be an integer from 5000 to 3600000",
    );
    expect(client.session.create).not.toHaveBeenCalled();
    expect(client.provider.list).not.toHaveBeenCalled();
  });

  it("treats host type-default preview overrides as absent", async () => {
    const { client } = mockClient();
    const tools = protocol(
      client,
      new MemoryRunStore(),
      () => 1_000,
      previewConfig,
    );

    const preview = output(
      await tools.cross_review_config.execute(
        {
          target: "HEAD",
          reviewModels: [],
          agents: 0,
          maxConcurrency: 0,
          reviewerTimeoutMs: 0,
        },
        context(),
      ),
    );

    expect(preview.reviewers).toEqual([
      { reviewer: 1, model: "a/one", focus: "security" },
      { reviewer: 2, model: "a/two" },
    ]);
    expect(preview.judge).toEqual({ model: "b/judge" });
    expect(preview.maxConcurrency).toBe(2);
    expect(preview.reviewerTimeoutMs).toBe(900_000);
    expect(client.session.create).not.toHaveBeenCalled();
  });

  it("rejects unavailable preview models without creating sessions", async () => {
    const { client } = mockClient();
    const tools = protocol(client, new MemoryRunStore());

    await expect(
      tools.cross_review_config.execute(
        { target: "HEAD", reviewModels: ["a/missing"], agents: 1 },
        context(),
      ),
    ).rejects.toThrow("Unavailable model: a/missing");
    expect(client.session.create).not.toHaveBeenCalled();
  });

  it("rejects preview from child sessions with a parentID", async () => {
    const { client } = mockClient();
    client.session.get = vi.fn().mockResolvedValue({
      data: { id: "child-session", parentID: "root-parent-session" },
    });
    const tools = protocol(client, new MemoryRunStore());

    await expect(
      tools.cross_review_config.execute(
        { target: "HEAD" },
        context("child-session"),
      ),
    ).rejects.toThrow(
      "cross_review_config can only be invoked from primary sessions",
    );
    expect(client.session.create).not.toHaveBeenCalled();
  });
});

describe("cross-review PR snapshot protocol", () => {
  const WORKTREE = "/state/run/worktree";
  const SNAPSHOT_DIR = `${WORKTREE}/.cross-review`;

  function okAdapter(url = "https://github.com/org/repo/pull/69") {
    return vi.fn().mockResolvedValue({
      ok: true,
      worktree: WORKTREE,
      snapshotDir: SNAPSHOT_DIR,
      meta: {
        schemaVersion: 1,
        forge: url.startsWith("https://gitcode.com/") ? "gitcode" : "github",
        target: url,
        url,
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
        mergeBaseSha: "c".repeat(40),
        fetchedAt: "2026-09-05T00:00:00.000Z",
      },
    });
  }

  function prProtocol(
    client: AsyncCrossReviewClient,
    store: CrossReviewRunStore,
    classifyTarget: (target: string, directory: string) => Promise<any>,
    runPrAdapter = okAdapter(),
    removeSnapshot: (worktree: string) => Promise<void> = vi.fn(),
    loadConfig: () => Promise<LoadedCrossReviewConfig> = loadedConfig,
    assertInvocation = vi.fn().mockResolvedValue(undefined),
  ) {
    // Child sessions report themselves bound to the snapshot worktree so
    // the S10 directory assertion passes; hostile-binding tests override
    // `session.get` themselves.
    client.session.get = vi
      .fn()
      .mockImplementation(async (input: any) =>
        input.path.id.startsWith("child-")
          ? { data: { id: input.path.id, directory: WORKTREE } }
          : { data: { id: input.path.id } },
      );
    const tools = createCrossReviewProtocolTools(client, {
      store,
      loadConfig,
      now: () => 1_000,
      createRunID: () => RUN_ID,
      canonicalize: async (directory) => directory,
      defaultWaitMs: 0,
      classifyTarget,
      runPrAdapter,
      stateRoot: "/state",
      removeSnapshot,
      assertInvocation,
    });
    return { tools, runPrAdapter, removeSnapshot, assertInvocation };
  }

  it.each([
    ["effect", "approve"],
    ["effect", "deny"],
    ["effect", "cancel"],
    ["effect", "revoke"],
    ["promise", "approve"],
    ["promise", "deny"],
    ["promise", "cancel"],
    ["promise", "revoke"],
  ] as const)(
    "waits for an executed host permission %s before async PR side effects: %s",
    async (shape, action) => {
      const { client } = mockClient();
      const store = new MemoryRunStore();
      const persist = vi.spyOn(store, "create");
      const classify = vi
        .fn()
        .mockResolvedValue({ kind: "pr", forge: "github" });
      const { tools, runPrAdapter, removeSnapshot, assertInvocation } =
        prProtocol(client, store, classify);
      const approval = pendingPermission({ ask: shape });
      const abort = new AbortController();
      const target = "https://github.com/org/repo/pull/69";
      const started = approval.execute(() =>
        tools.cross_review_start.execute(
          {
            target,
            reviewModels: ["a/one", "a/two"],
            agents: 2,
            judgeModel: "b/judge",
          },
          { ...context("parent", abort), ask: approval.ask },
        ),
      );
      const request = await approval.requested.promise;
      expect(request).toMatchObject({
        permission: "cross_review_start",
        always: [],
        metadata: {
          target,
          reviewerCount: 2,
          reviewModels: ["a/one", "a/two"],
          judgeModel: "b/judge",
        },
      });
      expect(request.patterns[0]).toContain("Start cross-review");
      expect(request.patterns[0]).toContain(target);
      expect(request.patterns[0]).toContain(
        "2 independent reviewers (a/one, a/two)",
      );
      expect(request.patterns[0]).toContain("token usage and cost");
      expect(approval.observedDirectories).toEqual(
        shape === "effect" ? ["/host-worktree"] : [],
      );
      expect(classify).toHaveBeenCalledOnce();
      expect(assertInvocation).toHaveBeenCalledOnce();
      expect(runPrAdapter).not.toHaveBeenCalled();
      expect(persist).not.toHaveBeenCalled();
      expect(store.cleanupExpiredRuns).not.toHaveBeenCalled();
      expect(client.session.create).not.toHaveBeenCalled();
      expect(client.session.promptAsync).not.toHaveBeenCalled();
      expect(removeSnapshot).not.toHaveBeenCalled();
      if (action === "approve") {
        approval.decision.resolve(undefined);
        expect(output(await started).runID).toBe(RUN_ID);
        expect(runPrAdapter).toHaveBeenCalledOnce();
        expect(persist).toHaveBeenCalledOnce();
        expect(client.session.create).toHaveBeenCalledTimes(3);
        expect(assertInvocation).toHaveBeenCalledTimes(2);
      } else {
        const rejected = expect(started).rejects.toThrow();
        if (action === "deny")
          approval.decision.reject(new Error("Permission denied"));
        else if (action === "revoke") {
          assertInvocation.mockRejectedValueOnce(new Error("command revoked"));
          approval.decision.resolve(undefined);
        } else abort.abort();
        await rejected;
        approval.decision.resolve(undefined);
        expect(runPrAdapter).not.toHaveBeenCalled();
        expect(persist).not.toHaveBeenCalled();
        expect(client.session.create).not.toHaveBeenCalled();
        expect(client.session.promptAsync).not.toHaveBeenCalled();
        expect(removeSnapshot).not.toHaveBeenCalled();
      }
    },
  );

  it("runs the adapter and binds reviewer sessions to the snapshot worktree (S1)", async () => {
    const { client, messages } = mockClient();
    const store = new MemoryRunStore();
    const classify = vi.fn().mockResolvedValue({ kind: "pr", forge: "github" });
    const { tools, runPrAdapter } = prProtocol(
      client,
      store,
      classify,
      okAdapter(),
    );

    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "https://github.com/org/repo/pull/69",
          reviewModels: ["a/one"],
          agents: 1,
          judgeModel: "b/judge",
        },
        context(),
      ),
    );

    expect(runPrAdapter).toHaveBeenCalledWith(
      expect.objectContaining({
        forge: "github",
        target: "https://github.com/org/repo/pull/69",
        runID: RUN_ID,
        stateRoot: "/state",
      }),
    );
    // PR runs never create an LLM gatherer session: one reviewer + one judge.
    expect(client.session.create).toHaveBeenCalledTimes(2);
    for (const call of client.session.create.mock.calls)
      expect(call[0].query.directory).toBe(WORKTREE);
    expect(started.phase).toBe("reviewing");
    expect(started).not.toHaveProperty("warning");
    expect(started.gatherer).toMatchObject({
      kind: "adapter",
      forge: "github",
    });
    expect(started.snapshot).toMatchObject({
      worktree: WORKTREE,
      forge: "github",
    });

    const run = store.runs.get(RUN_ID);
    expect(run?.snapshot).toMatchObject({ worktree: WORKTREE });
    expect(run?.gatherer).toBeUndefined();
    expect(run?.adapterGatherer).toMatchObject({
      kind: "adapter",
      status: "succeeded",
    });

    // Reviewer prompts use the snapshot directory and the snapshot brief.
    const prompt = client.session.promptAsync.mock.calls[0][0];
    expect(prompt.query.directory).toBe(WORKTREE);
    expect(prompt.body.parts[0].text).toContain(
      "isolated git worktree snapshot",
    );
    expect(prompt.body.parts[0].text).toContain(".cross-review/diff.patch");
    expect(prompt.body.parts[0].text).not.toContain("notes.md");
    expect(prompt.body.parts[0].text).not.toContain("materials/");
    expect(prompt.body.parts[0].text).not.toContain("Shared target context");
    expect(run?.snapshot?.notes).toBeUndefined();

    messages.set("child-1", completed("snapshot review"));
    const status = output(
      await tools.cross_review_status.execute(
        { runID: RUN_ID, includeOutputs: true },
        context(),
      ),
    );
    expect(status.reviewers[0]).toMatchObject({
      status: "succeeded",
      output: "snapshot review",
    });
    expect(client.session.messages.mock.calls[0][0].query.directory).toBe(
      WORKTREE,
    );
  });

  it("forwards caller context as adapter notes without embedding it in briefs (S2)", async () => {
    const { client } = mockClient();
    const classify = vi.fn().mockResolvedValue({ kind: "pr", forge: "github" });
    const store = new MemoryRunStore();
    const { tools, runPrAdapter } = prProtocol(client, store, classify);

    await tools.cross_review_start.execute(
      {
        target: "https://github.com/org/repo/pull/69",
        reviewModels: ["a/one"],
        agents: 1,
        context: "watch the auth rewrite",
      },
      context(),
    );

    expect(runPrAdapter).toHaveBeenCalledWith(
      expect.objectContaining({ notes: "watch the auth rewrite" }),
    );
    expect(store.runs.get(RUN_ID)?.snapshot?.notes).toBe(true);
    const brief =
      client.session.promptAsync.mock.calls[0][0].body.parts[0].text;
    expect(brief).not.toContain("watch the auth rewrite");
    expect(brief).not.toContain("Shared target context");
    expect(brief).toContain(".cross-review/notes.md (caller notes).");
    expect(brief).not.toContain("materials/");
  });

  it("does not emit an embed warning for oversized PR-snapshot caller context", async () => {
    const { client } = mockClient();
    const classify = vi.fn().mockResolvedValue({ kind: "pr", forge: "github" });
    const { tools, runPrAdapter } = prProtocol(
      client,
      new MemoryRunStore(),
      classify,
    );
    const oversized = `start-${"x".repeat(MAX_EMBEDDED_CONTEXT_LENGTH)}-end`;
    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "https://github.com/org/repo/pull/69",
          reviewModels: ["a/one"],
          agents: 1,
          context: oversized,
        },
        context(),
      ),
    );

    expect(started).not.toHaveProperty("warning");
    expect(runPrAdapter).toHaveBeenCalledWith(
      expect.objectContaining({ notes: oversized }),
    );
    const brief =
      client.session.promptAsync.mock.calls[0][0].body.parts[0].text;
    expect(brief).not.toContain("-end");
    expect(brief).not.toContain("Shared target context");
    expect(brief).not.toContain("context truncated");
  });

  it("does not forward whitespace-only context as adapter notes", async () => {
    const { client } = mockClient();
    const classify = vi.fn().mockResolvedValue({ kind: "pr", forge: "github" });
    const { tools, runPrAdapter } = prProtocol(
      client,
      new MemoryRunStore(),
      classify,
    );

    await tools.cross_review_start.execute(
      {
        target: "https://github.com/org/repo/pull/69",
        reviewModels: ["a/one"],
        agents: 1,
        context: "   ",
      },
      context(),
    );

    expect(runPrAdapter).toHaveBeenCalledWith(
      expect.not.objectContaining({ notes: expect.anything() }),
    );
    const notesArg = runPrAdapter.mock.calls[0]?.[0];
    expect(notesArg).not.toHaveProperty("notes");
  });

  it("does not warn about missing context for a parent-judged PR snapshot", async () => {
    const { client } = mockClient();
    const classify = vi.fn().mockResolvedValue({ kind: "pr", forge: "github" });
    const { tools } = prProtocol(client, new MemoryRunStore(), classify);
    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "https://github.com/org/repo/pull/69",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    );
    expect(started.phase).toBe("reviewing");
    expect(started).not.toHaveProperty("warning");
    expect(started.gatherer).toMatchObject({ kind: "adapter" });
  });

  it("chooses only verified snapshot roots and keeps the run in the parent project", async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), "pr-parent-")));
    const first = join(parent, "first");
    const second = join(parent, "second checkout");
    const git = (cwd: string, ...args: string[]) =>
      promisify(execFile)("git", ["-C", cwd, ...args]);
    try {
      await git(parent, "init", "-q");
      await git(
        parent,
        "remote",
        "add",
        "origin",
        "git@gitcode.com:other/project.git",
      );
      const { client } = mockClient();
      const store = new MemoryRunStore();
      const { tools, runPrAdapter } = prProtocol(
        client,
        store,
        classifyPrTargetInRepository,
      );
      const ctx = { ...context(), directory: parent };
      const args = {
        target: "https://github.com/org/repo/pull/42",
        reviewModels: ["a/one"],
        agents: 1,
      };
      const preview = async () =>
        output(await tools.cross_review_config.execute(args, ctx));
      vi.stubEnv(
        "OPEN_CODEASIER_PR_CHECKOUTS",
        JSON.stringify({ "github.com/org/repo": [first, first, second] }),
      );
      await expect(preview()).rejects.toThrow("No verified checkout");
      for (const root of [first, second]) {
        await git(parent, "init", "-q", root);
        await git(
          root,
          "remote",
          "add",
          "upstream",
          "git@github.com:org/repo.git",
        );
        if (root === first) expect((await preview()).checkout).toBe(first);
      }
      const selection = await preview();
      expect(selection.candidates).toEqual([first, second]);
      expect(selection.confirmation).toBeUndefined();
      await expect(tools.cross_review_start.execute(args, ctx)).rejects.toThrow(
        "Select a checkout",
      );
      await expect(
        tools.cross_review_start.execute({ ...args, checkout: parent }, ctx),
      ).rejects.toThrow("No verified checkout");
      const selected = { ...args, checkout: second };
      expect(
        output(await tools.cross_review_config.execute(selected, ctx))
          .repository,
      ).toContain(second);
      await git(second, "remote", "remove", "upstream");
      await expect(
        tools.cross_review_start.execute(selected, ctx),
      ).rejects.toThrow("No verified checkout");
      expect(runPrAdapter).not.toHaveBeenCalled();
      await tools.cross_review_start.execute({ ...args, checkout: first }, ctx);
      expect(runPrAdapter).toHaveBeenCalledWith(
        expect.objectContaining({ repo: first }),
      );
      expect(store.runs.get(RUN_ID)?.directory).toBe(parent);
      expect(client.session.create).toHaveBeenCalledWith(
        expect.objectContaining({ query: { directory: WORKTREE } }),
      );
    } finally {
      vi.unstubAllEnvs();
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("rejects an unrelated checkout before confirmation and rechecks remotes at start", async () => {
    const repo = await mkdtemp(join(tmpdir(), "protocol-pr-repository-"));
    const git = (...args: string[]) =>
      promisify(execFile)("git", ["-C", repo, ...args]);
    try {
      await git("init", "-q");
      await git(
        "remote",
        "add",
        "origin",
        "https://user:secret@github.com/other/project.git",
      );
      await git(
        "remote",
        "set-url",
        "--push",
        "origin",
        "git@gitcode.com:Ascend/msinsight.git",
      );
      const { client } = mockClient();
      const prepareConfirmation = vi.fn();
      const runPrAdapter = vi.fn();
      const tools = createCrossReviewProtocolTools(client, {
        store: new MemoryRunStore(),
        loadConfig: loadedConfig,
        prepareConfirmation,
        runPrAdapter,
      });
      const args = {
        target: "https://gitcode.com/Ascend/msinsight/pull/1563",
        reviewModels: ["a/one"],
        agents: 1,
      };
      const ctx = { ...context(), directory: repo };
      const preview = () => tools.cross_review_config.execute(args, ctx);
      await expect(preview()).rejects.toThrow(
        /repository mismatch.*github.com\/other\/project.*fresh \/cross-review/,
      );
      expect(prepareConfirmation).not.toHaveBeenCalled();
      await git(
        "remote",
        "add",
        "upstream",
        "git@gitcode.com:Ascend/msinsight.git",
      );
      expect(output(await preview()).repository).toBe(
        "Fetch repositories: github.com/other/project, gitcode.com/ascend/msinsight; PR repository: gitcode.com/ascend/msinsight (match)",
      );
      await git("remote", "remove", "upstream");
      await expect(tools.cross_review_start.execute(args, ctx)).rejects.toThrow(
        "repository mismatch",
      );
      expect(runPrAdapter).not.toHaveBeenCalled();
      expect(client.session.create).not.toHaveBeenCalled();
      for (const url of [
        "git@gitcode.com:me/msinsight.git",
        "https://github.com/me/msinsight.git",
        "ssh://mirror.internal/team/project.git",
      ]) {
        await git("remote", "set-url", "origin", url);
        expect(output(await preview()).repository).toContain("unverified");
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("classifies PR#<n> against repository remotes and runs the snapshot adapter", async () => {
    const execFileAsync = promisify(execFile);
    const repo = await mkdtemp(join(tmpdir(), "protocol-pr-alias-"));
    try {
      await execFileAsync("git", ["init", "-q", repo], { encoding: "utf8" });
      await execFileAsync(
        "git",
        [
          "-C",
          repo,
          "remote",
          "add",
          "origin",
          "https://github.com/org/repo.git",
        ],
        { encoding: "utf8" },
      );
      const { client } = mockClient();
      const { tools, runPrAdapter } = prProtocol(
        client,
        new MemoryRunStore(),
        classifyPrTargetInRepository,
      );
      const started = output(
        await tools.cross_review_start.execute(
          { target: "PR#116", reviewModels: ["a/one"], agents: 1 },
          { ...context(), directory: repo },
        ),
      );
      expect(runPrAdapter).toHaveBeenCalledWith(
        expect.objectContaining({
          forge: "github",
          target: "PR#116",
          repo,
        }),
      );
      expect(started.phase).toBe("reviewing");
      expect(started.gatherer).toMatchObject({
        kind: "adapter",
        forge: "github",
      });
      expect(client.session.create).toHaveBeenCalledOnce();
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it.each([undefined, "b/judge"])(
    "keeps the GitCode feedback destination through finalize (judge=%s)",
    async (judgeModel) => {
      const { client, messages } = mockClient();
      const url = "https://gitcode.com/org/repo/pull/5";
      const gitcodeConfig = () =>
        Promise.resolve({
          config: { gitcodeCli: "/opt/bin/gitcode" },
          sources: { project: "loaded", global: "absent" },
          projectPath: "/repo/.opencode/cross-review.json",
          globalPath: "/home/.config/opencode/cross-review.json",
        } as LoadedCrossReviewConfig);
      const classify = vi
        .fn()
        .mockResolvedValue({ kind: "pr", forge: "gitcode" });
      const { tools, runPrAdapter } = prProtocol(
        client,
        new MemoryRunStore(),
        classify,
        okAdapter(url),
        vi.fn(),
        gitcodeConfig,
      );

      await tools.cross_review_start.execute(
        {
          target: url,
          ...(judgeModel && { judgeModel }),
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      );

      expect(runPrAdapter).toHaveBeenCalledWith(
        expect.objectContaining({
          forge: "gitcode",
          gitcodeCli: "/opt/bin/gitcode",
        }),
      );
      messages.set("child-1", completed("finding"));
      const finalize = async () =>
        output(
          await tools.cross_review_finalize.execute(
            { runID: RUN_ID },
            context(),
          ),
        );
      if (judgeModel) {
        await finalize();
        messages.set("child-2", completed("verified"));
      }
      const result = await finalize();
      expect(result.feedback).toEqual({
        forge: "gitcode",
        url,
        headSha: "b".repeat(40),
        instruction: expect.stringContaining("gitcodeCli"),
      });
      expect((await finalize()).feedback).toEqual(result.feedback);
    },
  );

  it("persists a failed run, retains the snapshot, and creates no sessions on adapter failure (S5)", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    const classify = vi.fn().mockResolvedValue({ kind: "pr", forge: "github" });
    const failing = vi.fn().mockResolvedValue({
      ok: false,
      error: "gh not authenticated",
      snapshotPath: WORKTREE,
    });
    const { tools, removeSnapshot } = prProtocol(
      client,
      store,
      classify,
      failing,
    );

    await expect(
      tools.cross_review_start.execute(
        {
          target: "https://github.com/org/repo/pull/69",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    ).rejects.toThrow(
      "gh not authenticated (snapshot retained at /state/run/worktree)",
    );
    expect(client.session.create).not.toHaveBeenCalled();
    expect(removeSnapshot).not.toHaveBeenCalled();
    const run = store.runs.get(RUN_ID);
    expect(run).toMatchObject({
      phase: "failed",
      reviewers: [],
    });
    // The manifest pins the runner-reported retained path (reality), not
    // the derived stateRoot/runID layout, so cleanup removes the right
    // directory even with a custom adapter runner.
    expect(run?.snapshot).toMatchObject({
      worktree: WORKTREE,
    });
    // The snapshotDir derives from the reported worktree, preserving the
    // snapshotDir == join(worktree, ".cross-review") invariant.
    expect(run?.snapshot).toMatchObject({
      snapshotDir: `${WORKTREE}/.cross-review`,
    });
    expect(run?.adapterGatherer).toMatchObject({
      kind: "adapter",
      status: "failed",
    });
  });

  it("finalize reports a definite failure for terminal failed manifests, not still-running", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    // Simulate a failed manifest persisted by an earlier gather failure: a
    // terminal phase with no finalResult (the legacy tool and the failed
    // gather path both persist this shape).
    await store.create({
      schemaVersion: 1,
      runID: RUN_ID,
      directory: "/repo",
      ownerSessionID: "parent",
      createdAt: 1_000,
      updatedAt: 1_000,
      phase: "failed",
      target: "https://github.com/org/repo/pull/69",
      brief: "PR snapshot run failed: gh not authenticated",
      quorum: 1,
      maxConcurrency: 1,
      reviewerTimeoutMs: 0,
      configSources: { project: "loaded", global: "absent" },
      projectConfigPath: "/repo/.opencode/cross-review.json",
      globalConfigPath: "/home/.config/opencode/cross-review.json",
      reviewers: [],
      snapshot: {
        worktree: WORKTREE,
        snapshotDir: SNAPSHOT_DIR,
        forge: "github",
      },
      adapterGatherer: {
        kind: "adapter",
        forge: "github",
        status: "failed",
        startedAt: 1_000,
        completedAt: 1_000,
        error: "gh not authenticated",
      },
    });
    const classify = vi.fn().mockResolvedValue({ kind: "pr", forge: "github" });
    const removeSnapshot = vi.fn().mockResolvedValue(undefined);
    const { tools } = prProtocol(
      client,
      store,
      classify,
      okAdapter(),
      removeSnapshot,
    );

    const finalized = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );

    // Not "still running": a terminal failed run reports a definite
    // failure with adapter gatherer provenance.
    expect(finalized).toMatchObject({
      runID: RUN_ID,
      phase: "failed",
      status: "gather-failed",
      target: "https://github.com/org/repo/pull/69",
      reviewers: [],
      gatherer: {
        kind: "adapter",
        forge: "github",
        status: "failed",
      },
    });
    // The retained snapshot stays for the 7-day expired-run cleanup (S5).
    expect(removeSnapshot).not.toHaveBeenCalled();
    // The finalResult is persisted so later calls return it directly.
    const stored = store.runs.get(RUN_ID);
    expect(stored?.finalResult).toMatchObject({ status: "gather-failed" });
  });

  it("rejects unknown forges before any adapter or session activity (S8)", async () => {
    const { client } = mockClient();
    const store = new MemoryRunStore();
    const classify = vi
      .fn()
      .mockResolvedValue({ kind: "error", message: "unknown forge" });
    const { tools, runPrAdapter } = prProtocol(client, store, classify);

    await expect(
      tools.cross_review_start.execute(
        {
          target: "#42",
          context: "already gathered",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    ).rejects.toThrow("unknown forge");
    expect(runPrAdapter).not.toHaveBeenCalled();
    expect(client.session.create).not.toHaveBeenCalled();
    expect(store.runs.size).toBe(0);
  });

  it("keeps legacy targets on the LLM gatherer path", async () => {
    const { client } = mockClient();
    const classify = vi.fn().mockResolvedValue({ kind: "legacy" });
    const { tools, runPrAdapter } = prProtocol(
      client,
      new MemoryRunStore(),
      classify,
    );

    const started = output(
      await tools.cross_review_start.execute(
        {
          target: "main...HEAD",
          reviewModels: ["a/one"],
          agents: 1,
          judgeModel: "b/judge",
        },
        context(),
      ),
    );

    expect(runPrAdapter).not.toHaveBeenCalled();
    expect(started.phase).toBe("gathering");
    expect(client.session.create).toHaveBeenCalledTimes(2);
    expect(client.session.create.mock.calls[0][0].query.directory).toBe(
      "/repo",
    );
  });

  it("removes the snapshot worktree on cancel (S9)", async () => {
    const { client } = mockClient();
    const classify = vi.fn().mockResolvedValue({ kind: "pr", forge: "github" });
    const removeSnapshot = vi.fn().mockResolvedValue(undefined);
    const { tools } = prProtocol(
      client,
      new MemoryRunStore(),
      classify,
      okAdapter(),
      removeSnapshot,
    );
    await tools.cross_review_start.execute(
      {
        target: "https://github.com/org/repo/pull/69",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );

    const cancelled = output(
      await tools.cross_review_cancel.execute({ runID: RUN_ID }, context()),
    );

    expect(cancelled.phase).toBe("cancelled");
    expect(removeSnapshot).toHaveBeenCalledWith(WORKTREE);
    // Active child sessions are aborted against the snapshot directory.
    expect(client.session.abort).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { id: "child-1" },
        query: { directory: WORKTREE },
      }),
    );
  });

  it("retains the snapshot for parent consolidation and releases it on cancel", async () => {
    const { client, messages } = mockClient();
    const classify = vi.fn().mockResolvedValue({ kind: "pr", forge: "github" });
    const removeSnapshot = vi.fn().mockResolvedValue(undefined);
    const { tools } = prProtocol(
      client,
      new MemoryRunStore(),
      classify,
      okAdapter(),
      removeSnapshot,
    );
    await tools.cross_review_start.execute(
      {
        target: "https://github.com/org/repo/pull/69",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );
    messages.set("child-1", completed("done"));

    const finalized = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );

    expect(finalized.phase).toBe("completed");
    expect(finalized.snapshot.worktree).toBe(WORKTREE);
    expect(removeSnapshot).not.toHaveBeenCalled();
    await tools.cross_review_cancel.execute({ runID: RUN_ID }, context());
    expect(removeSnapshot).toHaveBeenCalledWith(WORKTREE);
  });

  it("reclaims expired runs after finalize and cancel without dropping a live snapshot", async () => {
    const { client, messages } = mockClient();
    const classify = vi.fn().mockResolvedValue({ kind: "pr", forge: "github" });
    const store = new MemoryRunStore();
    const removeSnapshot = vi.fn().mockResolvedValue(undefined);
    const { tools } = prProtocol(
      client,
      store,
      classify,
      okAdapter(),
      removeSnapshot,
    );
    await tools.cross_review_start.execute(
      {
        target: "https://github.com/org/repo/pull/69",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );
    messages.set("child-1", completed("done"));
    store.cleanupExpiredRuns.mockClear();

    const finalized = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );

    expect(finalized.phase).toBe("completed");
    expect(finalized.snapshot.worktree).toBe(WORKTREE);
    expect(removeSnapshot).not.toHaveBeenCalled();
    expect(store.cleanupExpiredRuns).toHaveBeenCalledTimes(1);
    store.cleanupExpiredRuns.mockClear();

    await tools.cross_review_cancel.execute({ runID: RUN_ID }, context());
    expect(removeSnapshot).toHaveBeenCalledWith(WORKTREE);
    expect(store.cleanupExpiredRuns).toHaveBeenCalledTimes(1);
  });

  it("retains the snapshot when quorum is not met", async () => {
    const { client, messages } = mockClient();
    const classify = vi.fn().mockResolvedValue({ kind: "pr", forge: "github" });
    const removeSnapshot = vi.fn().mockResolvedValue(undefined);
    const { tools } = prProtocol(
      client,
      new MemoryRunStore(),
      classify,
      okAdapter(),
      removeSnapshot,
    );
    await tools.cross_review_start.execute(
      {
        target: "https://github.com/org/repo/pull/69",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );
    messages.set(
      "child-1",
      failed("APIError", { message: "rate limited" } as any),
    );

    const finalized = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );

    expect(finalized.phase).toBe("quorum-not-met");
    expect(removeSnapshot).not.toHaveBeenCalled();
  });

  it("fails closed and cleans the orphan when the runtime binds the child elsewhere (S10)", async () => {
    const { client } = mockClient();
    const classify = vi.fn().mockResolvedValue({ kind: "pr", forge: "github" });
    const store = new MemoryRunStore();
    const removeSnapshot = vi.fn().mockResolvedValue(undefined);
    const { tools } = prProtocol(
      client,
      store,
      classify,
      okAdapter(),
      removeSnapshot,
    );
    // Hostile binding, installed after prProtocol's cooperative default.
    client.session.get = vi
      .fn()
      .mockImplementation(async (input: any) =>
        input.path.id.startsWith("child-")
          ? { data: { id: input.path.id, directory: "/elsewhere" } }
          : { data: { id: input.path.id } },
      );

    await expect(
      tools.cross_review_start.execute(
        {
          target: "https://github.com/org/repo/pull/69",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    ).rejects.toThrow("refusing to review the wrong checkout");
    // The orphan snapshot is removed because no manifest references it.
    expect(removeSnapshot).toHaveBeenCalledWith(WORKTREE);
    expect(store.runs.size).toBe(0);
    expect(client.session.abort).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { id: "child-1" },
        query: { directory: WORKTREE },
      }),
    );
  });

  it("includes the adapter gatherer in final results for PR runs", async () => {
    const { client, messages } = mockClient();
    const classify = vi.fn().mockResolvedValue({ kind: "pr", forge: "github" });
    const removeSnapshot = vi.fn().mockResolvedValue(undefined);
    const { tools } = prProtocol(
      client,
      new MemoryRunStore(),
      classify,
      okAdapter(),
      removeSnapshot,
    );
    await tools.cross_review_start.execute(
      {
        target: "https://github.com/org/repo/pull/69",
        reviewModels: ["a/one"],
        agents: 1,
      },
      context(),
    );
    messages.set("child-1", completed("reviewer verdict"));

    const finalized = output(
      await tools.cross_review_finalize.execute({ runID: RUN_ID }, context()),
    );

    // The final result reports the adapter gatherer exactly as status does.
    expect(finalized.gatherer).toMatchObject({ kind: "adapter" });
    expect(finalized.gatherer.model).toBeUndefined();
    expect(removeSnapshot).not.toHaveBeenCalled();
  });
});

describe("PR snapshot fail-closed gaps", () => {
  const WORKTREE = "/state/run/worktree";

  function okAdapter() {
    return vi.fn().mockResolvedValue({
      ok: true,
      worktree: WORKTREE,
      snapshotDir: `${WORKTREE}/.cross-review`,
      meta: {
        schemaVersion: 1,
        forge: "github",
        target: "https://github.com/org/repo/pull/69",
        url: "https://github.com/org/repo/pull/69",
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
        mergeBaseSha: "c".repeat(40),
        fetchedAt: "2026-09-05T00:00:00.000Z",
      },
    });
  }

  function prTools(
    sessionGet: (input: any) => Promise<any>,
    loaded: () => Promise<LoadedCrossReviewConfig> = loadedConfig,
  ) {
    const { client } = mockClient();
    client.session.get = vi.fn().mockImplementation(sessionGet);
    const store = new MemoryRunStore();
    const removeSnapshot = vi.fn().mockResolvedValue(undefined);
    const tools = createCrossReviewProtocolTools(client, {
      store,
      loadConfig: loaded,
      now: () => 1_000,
      createRunID: () => RUN_ID,
      canonicalize: async (directory) => directory,
      defaultWaitMs: 0,
      classifyTarget: vi
        .fn()
        .mockResolvedValue({ kind: "pr", forge: "github" }),
      runPrAdapter: okAdapter(),
      stateRoot: "/state",
      removeSnapshot,
    });
    return { client, store, tools, removeSnapshot };
  }

  it("fails closed when a child session reports no bound directory", async () => {
    const { tools, removeSnapshot, store } = prTools(async (input) => ({
      data: { id: input.path.id },
    }));
    await expect(
      tools.cross_review_start.execute(
        {
          target: "https://github.com/org/repo/pull/69",
          reviewModels: ["a/one"],
          agents: 1,
        },
        context(),
      ),
    ).rejects.toThrow("reports no bound directory");
    // Orphan snapshot is cleaned because no manifest persisted.
    expect(removeSnapshot).toHaveBeenCalledWith(WORKTREE);
    expect(store.runs.size).toBe(0);
  });

  it("fails closed when the judge session is bound elsewhere", async () => {
    const { tools, removeSnapshot, store } = prTools(async (input) => ({
      data: {
        id: input.path.id,
        // child-1 is the reviewer (cooperative), child-2 is the judge.
        ...(input.path.id === "child-2"
          ? { directory: "/elsewhere" }
          : { directory: WORKTREE }),
      },
    }));
    await expect(
      tools.cross_review_start.execute(
        {
          target: "https://github.com/org/repo/pull/69",
          reviewModels: ["a/one"],
          agents: 1,
          judgeModel: "b/judge",
        },
        context(),
      ),
    ).rejects.toThrow("refusing to review the wrong checkout");
    expect(removeSnapshot).toHaveBeenCalledWith(WORKTREE);
    expect(store.runs.size).toBe(0);
  });
});
