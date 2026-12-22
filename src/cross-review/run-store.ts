import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { lock } from "proper-lockfile";
import { defaultRemoveSnapshot } from "./pr-gather.js";

export const RUN_SCHEMA_VERSION = 4;
export const RUN_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type ReviewerRunStatus =
  | "queued"
  | "starting"
  | "running"
  | "retrying"
  | "timeout_pending"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "cancelled";

export type ReviewerRun = {
  interrupted?: boolean;
  verifyIdle?: boolean;
  previousAttempts?: Array<{ sessionID: string; messageID: string }>;
  reviewer: number;
  model: string;
  focus?: string;
  sessionID: string;
  messageID: string;
  status: ReviewerRunStatus;
  startedAt?: number;
  deadlineAt?: number;
  latestActivityAt?: number;
  timeoutDetectedAt?: number;
  timeoutExtensions?: number;
  completedAt?: number;
  retry?: { attempt: number; message: string; next: number };
  output?: string;
  error?: string;
};

export type JudgeRun = {
  model: string;
  sessionID: string;
  messageID: string;
  status:
    | "queued"
    | "starting"
    | "running"
    | "retrying"
    | "timeout_pending"
    | "succeeded"
    | "failed"
    | "timed_out"
    | "cancelled";
  startedAt?: number;
  deadlineAt?: number;
  latestActivityAt?: number;
  timeoutDetectedAt?: number;
  timeoutExtensions?: number;
  completedAt?: number;
  retry?: { attempt: number; message: string; next: number };
  output?: string;
  error?: string;
};

export type GathererRun = {
  model: string;
  sessionID: string;
  messageID: string;
  status:
    | "queued"
    | "starting"
    | "running"
    | "retrying"
    | "timeout_pending"
    | "succeeded"
    | "failed"
    | "timed_out"
    | "cancelled";
  startedAt?: number;
  deadlineAt?: number;
  latestActivityAt?: number;
  timeoutDetectedAt?: number;
  timeoutExtensions?: number;
  completedAt?: number;
  retry?: { attempt: number; message: string; next: number };
  output?: string;
  error?: string;
};

/**
 * Adapter-based gatherer for classified pull requests: no LLM session, no
 * model, no reviewer concurrency slot, and never `timeout_pending`.
 */
export type AdapterGathererRun = {
  kind: "adapter";
  forge: "github" | "gitcode";
  status: "succeeded" | "failed";
  startedAt?: number;
  completedAt?: number;
  error?: string;
};

export type CrossReviewRunPhase =
  | "gathering"
  | "reviewing"
  | "judging"
  | "completed"
  | "quorum-not-met"
  | "failed"
  | "cancelled";

export type CrossReviewRun = {
  recovery?: { scope: string; instance: string; pid?: number };
  schemaVersion: typeof RUN_SCHEMA_VERSION;
  runID: string;
  directory: string;
  ownerSessionID: string;
  createdAt: number;
  updatedAt: number;
  phase: CrossReviewRunPhase;
  target: string;
  brief: string;
  context?: string;
  warning?: string;
  /** Tightest known reviewer/judge window budget in ASCII-equivalent units; omitted when it equals the schema cap. */
  embedLimit?: number;
  quorum: number;
  maxConcurrency: number;
  reviewerTimeoutMs: number;
  judgeModel?: string;
  configSources: { project: "loaded" | "absent"; global: "loaded" | "absent" };
  projectConfigPath: string;
  globalConfigPath: string;
  reviewers: ReviewerRun[];
  gatherer?: GathererRun;
  /** Run-private evidence, retained for parent consolidation until release or TTL. */
  snapshot?: {
    evidenceDigest?: string;
    /** Detached worktree; reviewer/judge `query.directory`. */
    worktree: string;
    /** `.cross-review` contract directory inside the worktree. */
    snapshotDir: string;
    forge?: "github" | "gitcode";
    /** Omitted only in manifests persisted before parent packs were supported. */
    source?: "parent-pack" | "adapter";
    /** Original project-relative pack path, recorded only after a successful copy. */
    evidenceDir?: string;
    /** True when caller notes were written to `.cross-review/notes.md`. */
    notes?: boolean;
    /** Canonical PR URL; unknown when the adapter failed early. */
    url?: string;
    headSha?: string;
    mergeBaseSha?: string;
  };
  /** Adapter gatherer (classified PRs); never an LLM session. */
  adapterGatherer?: AdapterGathererRun;
  judge?: JudgeRun;
  finalResult?: Record<string, unknown>;
};

export type SaveRun = () => Promise<void>;

export type RunStoreError = {
  code: "MANIFEST_CORRUPT" | "MANIFEST_NOT_FOUND";
  detail: string;
  runID?: string;
};

export type ListByOwnerResult = {
  runs: CrossReviewRun[];
  errors: RunStoreError[];
};

export type ReadRunResult = { run: CrossReviewRun } | { error: RunStoreError };

export interface CrossReviewRunStore {
  create(run: CrossReviewRun): Promise<void>;
  withRun<T>(
    runID: string,
    action: (run: CrossReviewRun, save: SaveRun) => Promise<T>,
  ): Promise<T>;
  listByOwner(ownerSessionID: string): Promise<ListByOwnerResult>;
  read(runID: string): Promise<ReadRunResult>;
  /**
   * Best-effort GC of manifests whose `updatedAt` is older than
   * {@link EXPIRED_RUN_RETENTION_MS}, including abandoned non-terminal
   * phases. `updatedAt` is the only liveness signal.
   */
  cleanupExpiredRuns(): Promise<void>;
}

const STALE_LOCK_MS = 60_000;
const LOCK_UPDATE_MS = 10_000;
// The lock holder can perform several SDK requests (status plus per-active
// reviewer messages and aborts, each up to 15s). Wait long enough that a
// concurrent poll after reload does not give up before the holder finishes.
const LOCK_RETRIES = 4_800;
export const EXPIRED_RUN_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const OPEN_CODEASIER_STATE_HOME = "OPEN_CODEASIER_STATE_HOME";
const LOCAL_LOCKS = new Map<string, Promise<void>>();

/**
 * Cross-review state root. One home path so a single
 * `~/.open-codeasier/cross-review/**` `external_directory` rule works on
 * every platform. `OPEN_CODEASIER_STATE_HOME` replaces the home parent
 * (`$OPEN_CODEASIER_STATE_HOME/cross-review`). Dropping `XDG_STATE_HOME`
 * and the per-platform roots is a write-path break; those locations stay
 * on the lookup list so existing runs are not orphaned.
 */
export function defaultCrossReviewStateDirectory(
  environment: NodeJS.ProcessEnv = process.env,
  home = homedir(),
) {
  const override = environment[OPEN_CODEASIER_STATE_HOME];
  if (override) return join(override, "cross-review");
  return join(home, ".open-codeasier", "cross-review");
}

/** Historical write roots kept for list/read/GC/migration. */
export function legacyCrossReviewStateDirectories(
  environment: NodeJS.ProcessEnv = process.env,
  home = homedir(),
) {
  return [
    ...new Set(
      [
        environment.XDG_STATE_HOME
          ? join(environment.XDG_STATE_HOME, "open-codeasier", "cross-review")
          : undefined,
        join(
          home,
          "Library",
          "Application Support",
          "open-codeasier",
          "cross-review",
        ),
        join(
          environment.LOCALAPPDATA ?? join(home, "AppData", "Local"),
          "open-codeasier",
          "cross-review",
        ),
        join(home, ".local", "state", "open-codeasier", "cross-review"),
      ].filter((path): path is string => path !== undefined),
    ),
  ];
}

function defaultExtraRoots(root: string) {
  return root === defaultCrossReviewStateDirectory()
    ? legacyCrossReviewStateDirectories()
    : [];
}

async function pathExists(path: string) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function relocateFile(from: string, to: string) {
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await writeFile(to, await readFile(from), { mode: 0o600 });
    await unlink(from);
  }
}

function assertRunID(runID: string) {
  if (!RUN_ID.test(runID))
    throw new Error(`Invalid cross-review run ID: ${runID}`);
}

function corruptManifestError(runID: string): RunStoreError {
  return {
    code: "MANIFEST_CORRUPT",
    runID,
    detail: "Corrupt or unsupported cross-review run manifest",
  };
}

function parseRun(path: string, content: string): CrossReviewRun {
  const parsed: unknown = JSON.parse(content);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { schemaVersion?: unknown }).schemaVersion !== "number"
  )
    throw new Error(`Unsupported cross-review run manifest: ${path}`);
  const version = (parsed as { schemaVersion: number }).schemaVersion;
  if (version < 1 || version > RUN_SCHEMA_VERSION)
    throw new Error(`Unsupported cross-review run manifest: ${path}`);
  if (version < RUN_SCHEMA_VERSION)
    (parsed as Record<string, unknown>).schemaVersion = RUN_SCHEMA_VERSION;
  return parsed as CrossReviewRun;
}

async function acquireLocalLock(key: string) {
  const previous = LOCAL_LOCKS.get(key) ?? Promise.resolve();
  let releaseGate: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const tail = previous.then(() => gate);
  LOCAL_LOCKS.set(key, tail);
  await previous;
  return () => {
    releaseGate();
    void tail.finally(() => {
      if (LOCAL_LOCKS.get(key) === tail) LOCAL_LOCKS.delete(key);
    });
  };
}

export class FileCrossReviewRunStore implements CrossReviewRunStore {
  private readonly lookupRoots: string[];

  constructor(
    private readonly root = defaultCrossReviewStateDirectory(),
    private readonly now: () => number = Date.now,
    private readonly removeSnapshot: (
      worktree: string,
    ) => Promise<void> = defaultRemoveSnapshot,
    extraRoots?: readonly string[],
  ) {
    this.lookupRoots = [
      ...new Set([root, ...(extraRoots ?? defaultExtraRoots(root))]),
    ];
  }

  private runPath(runID: string, root = this.root) {
    assertRunID(runID);
    return join(root, `${runID}.json`);
  }

  private lockPath(runID: string, root = this.root) {
    assertRunID(runID);
    return join(root, `${runID}.lock`);
  }

  private async ensureRoot() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
  }

  private async writeAtomic(path: string, run: CrossReviewRun) {
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(run)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  }

  private async locate(
    runID: string,
  ): Promise<{ root: string; path: string } | undefined> {
    assertRunID(runID);
    for (const root of this.lookupRoots) {
      const path = this.runPath(runID, root);
      if (await pathExists(path)) return { root, path };
    }
    return undefined;
  }

  private async acquire(
    runID: string,
    retries = LOCK_RETRIES,
    root = this.root,
  ) {
    if (root === this.root) await this.ensureRoot();
    const target = join(root, runID);
    const releaseLocal = await acquireLocalLock(target);
    try {
      const releaseFile = await lock(target, {
        realpath: false,
        lockfilePath: this.lockPath(runID, root),
        stale: STALE_LOCK_MS,
        update: LOCK_UPDATE_MS,
        retries: {
          retries,
          factor: 1,
          minTimeout: 25,
          maxTimeout: 25,
          randomize: false,
        },
      });
      return async () => {
        try {
          await releaseFile();
        } finally {
          releaseLocal();
        }
      };
    } catch (error) {
      releaseLocal();
      throw error;
    }
  }

  async create(run: CrossReviewRun) {
    assertRunID(run.runID);
    await this.ensureRoot();
    const release = await this.acquire(run.runID);
    try {
      const path = this.runPath(run.runID);
      try {
        await stat(path);
        throw new Error(`Cross-review run already exists: ${run.runID}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await this.writeAtomic(path, run);
    } finally {
      await release();
    }
    await this.cleanupExpiredRuns().catch(() => undefined);
  }

  async withRun<T>(
    runID: string,
    action: (run: CrossReviewRun, save: SaveRun) => Promise<T>,
    attempt = 0,
  ): Promise<T> {
    const located = await this.locate(runID);
    if (located === undefined)
      throw new Error(`Cross-review run not found: ${runID}`);
    const release = await this.acquire(runID, LOCK_RETRIES, located.root);
    let released = false;
    try {
      let run: CrossReviewRun;
      try {
        run = parseRun(located.path, await readFile(located.path, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          if (attempt === 0) {
            await release();
            released = true;
            return this.withRun(runID, action, 1);
          }
          throw new Error(`Cross-review run not found: ${runID}`);
        }
        throw error;
      }
      const save = async () => {
        run.updatedAt = this.now();
        await this.writeAtomic(located.path, run);
      };
      const result = await action(run, save);
      await save();
      return result;
    } finally {
      if (!released) await release();
    }
  }

  async listByOwner(ownerSessionID: string): Promise<ListByOwnerResult> {
    return this.listMatching((run) => run.ownerSessionID === ownerSessionID);
  }

  async listRecoverable(directory: string, scope: string, instance: string) {
    return this.listMatching(
      (run) =>
        run.directory === directory &&
        run.recovery?.scope === scope &&
        run.recovery.instance !== instance &&
        run.updatedAt >= this.now() - EXPIRED_RUN_RETENTION_MS &&
        ["gathering", "reviewing", "judging"].includes(run.phase),
    );
  }

  private async listMatching(
    matches: (run: CrossReviewRun) => boolean,
  ): Promise<ListByOwnerResult> {
    const runs: CrossReviewRun[] = [];
    const errors: RunStoreError[] = [];
    const seen = new Set<string>();
    let sawRoot = false;
    for (const root of this.lookupRoots) {
      let entries: string[];
      try {
        entries = await readdir(root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      sawRoot = true;
      for (const entry of entries) {
        if (!entry.endsWith(".json")) continue;
        const runID = entry.slice(0, -".json".length);
        if (!RUN_ID.test(runID) || seen.has(runID)) continue;
        seen.add(runID);
        try {
          const run = parseRun(
            join(root, entry),
            await readFile(join(root, entry), "utf8"),
          );
          if (run.runID !== runID) throw new Error("Mismatched run ID");
          if (matches(run)) runs.push(run);
        } catch {
          errors.push(corruptManifestError(runID));
        }
      }
    }
    if (!sawRoot) return { runs: [], errors: [] };
    runs.sort(
      (left, right) =>
        left.createdAt - right.createdAt ||
        left.runID.localeCompare(right.runID),
    );
    return { runs, errors };
  }

  async read(runID: string): Promise<ReadRunResult> {
    const located = await this.locate(runID);
    if (located === undefined)
      return {
        error: {
          code: "MANIFEST_NOT_FOUND",
          runID,
          detail: `Cross-review run not found: ${runID}`,
        },
      };
    try {
      return {
        run: parseRun(located.path, await readFile(located.path, "utf8")),
      };
    } catch {
      return { error: corruptManifestError(runID) };
    }
  }

  async cleanupExpiredRuns() {
    for (const root of this.lookupRoots) await this.cleanupExpiredIn(root);
    await this.migrateReleasedRuns();
  }

  private async cleanupExpiredIn(root: string) {
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const cutoff = this.now() - EXPIRED_RUN_RETENTION_MS;
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const runID = entry.slice(0, -".json".length);
      if (!RUN_ID.test(runID)) continue;
      const path = join(root, entry);
      let release: (() => Promise<void>) | undefined;
      try {
        const candidate = parseRun(path, await readFile(path, "utf8"));
        if (candidate.updatedAt >= cutoff) continue;
        release = await this.acquire(runID, 0, root);
        const run = parseRun(path, await readFile(path, "utf8"));
        if (run.updatedAt < cutoff) {
          // Terminal and abandoned non-terminal runs may still hold a
          // snapshot worktree. Remove it (worktree-aware) before the
          // manifest is unlinked so git metadata never leaks. Removal
          // errors must not keep the manifest alive forever: unlink
          // regardless so the retry loop terminates.
          if (run.snapshot !== undefined) {
            try {
              await this.removeSnapshot(run.snapshot.worktree);
            } catch {
              // Snapshot removal is best-effort; the manifest still goes.
            }
          }
          await unlink(path);
        }
      } catch {
        // A corrupt or concurrently replaced manifest is left for diagnosis.
      } finally {
        await release?.().catch(() => undefined);
      }
    }
  }

  /**
   * Move released manifests (no live snapshot worktree) from legacy roots
   * onto the current root. Live git worktrees stay put: a plain `mv`
   * breaks `gitdir` / `.git` and `defaultRemoveSnapshot`.
   */
  private async migrateReleasedRuns() {
    const extras = this.lookupRoots.filter((root) => root !== this.root);
    if (extras.length === 0) return;
    await this.ensureRoot();
    for (const extra of extras) {
      let entries: string[];
      try {
        entries = await readdir(extra);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.endsWith(".json")) continue;
        const runID = entry.slice(0, -".json".length);
        if (!RUN_ID.test(runID)) continue;
        const extraPath = join(extra, entry);
        const primaryPath = this.runPath(runID);
        if (await pathExists(primaryPath)) continue;
        let release: (() => Promise<void>) | undefined;
        try {
          const candidate = parseRun(
            extraPath,
            await readFile(extraPath, "utf8"),
          );
          if (await snapshotWorktreeExists(candidate)) continue;
          release = await this.acquire(runID, 0, extra);
          const run = parseRun(extraPath, await readFile(extraPath, "utf8"));
          if (await snapshotWorktreeExists(run)) continue;
          if (await pathExists(primaryPath)) continue;
          await relocateFile(extraPath, primaryPath);
        } catch {
          // Leave a locked, corrupt, or concurrently replaced manifest.
        } finally {
          await release?.().catch(() => undefined);
        }
      }
    }
  }
}

async function snapshotWorktreeExists(run: CrossReviewRun) {
  return (
    run.snapshot !== undefined && (await pathExists(run.snapshot.worktree))
  );
}
