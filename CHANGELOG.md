# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.5.0] - 2026-12-22

### Added

- Monitor cross-review runs through OpenCode V2 session events. When the host
  provides `session.synthetic`, start, status, and finalize return
  `monitoring: "events"` and omit `pollAfterMs`: the plugin advances the
  reviewer queue and deadline checks from child execution events, attaches a
  run notification to a matching native parent request when possible (waiting
  up to 250 ms), and otherwise queues a separate message; if the attached
  notification is unacknowledged for 30 seconds, it queues one reminder.
  Event-capable hosts scan unexpired active runs created by this version on
  plugin load and reattach monitoring. Disconnected event streams and hosts
  without `session.synthetic` keep the polling protocol.
- Support cross-repository PR snapshots from configured checkout roots.
  `OPEN_CODEASIER_PR_CHECKOUTS` maps lowercase `host/owner/repo` keys to 1-16
  absolute checkout roots whose fetch remotes match the key; a single match is
  shown in the startup confirmation, and multiple matches return `candidates`
  that must be selected before previewing again with `checkout`. The selected
  checkout is bound to the confirmation plan and re-verified before adapter
  I/O. Obviously unrelated checkouts are rejected, potential forks and mirrors
  show an unverified notice, and bare PR numbers still refer to the current
  project. GitCode `/merge_requests/<n>` URLs are recognized as PR targets and
  keep their owner and repository through preview and start, using the
  equivalent `/pull/<n>` URL only for the GitCode CLI lookup.
- Recover interrupted OpenCode V2 cross-review runs. Reviewers interrupted
  before completion are reported as `recoveryRequired` with the exact
  `/cross-review recover <runID>` command; finalization is blocked until the
  user issues that command and confirms the interrupted slots and additional
  cost, or explicitly keeps partial results with `recoveryAction: "keep"`.
  Recovery keeps successful results and quorum, verifies the original snapshot
  worktree, pinned commit, and evidence digest, and starts fresh read-only child
  sessions only for interrupted reviewers without resuming partial responses.
  Missing snapshots, changed child bindings, and another live owner process
  block takeover. Run manifests persist the recovery identity, evidence digest,
  and previous attempts.
- Include GitCode feedback provenance in finalize results and document posting
  verified findings only on explicit user request with the configured
  `gitcodeCli` (`pr comment` with an explicit `-R` base repository, live PR
  head verification, and existing-comment checks), never falling back to `gh`.

## [0.4.0] - 2026-11-24

### Added

- Load the same tools on OpenCode V2. The package root export keeps the V1
  `server()` entry and adds `setup()`, which registers `cross_review`, the
  async cross-review protocol, `session_review`, and `cross_review_audit`.
  On V2, a native `/cross-review` command binds authorization to its admitted
  user message, and startup still requires the separate `question` answer.
  Missing start permission defaults do not reorder configured rules. Child
  status is tracked from host events because the V2 plugin context has no
  status query.

## [0.3.8] - 2026-11-06

### Fixed

- Preserve the invoked slash command and its arguments in OpenCode's expanded
  workflow prompts, so models can recognize an explicit `/cross-review` request
  without asking the user to resend it. Runtime command provenance and the
  separate startup confirmation remain required.
- Fetch PR snapshots from the PR repository's upstream remote when `origin` is a
  fork, preferring remotes that match the PR repository and reporting the
  repository path, remotes tried, and recovery steps when fetching fails.
- Bound hung PR snapshot fetches so the origin fallback can still run, and keep
  partial-clone fetch URLs whose local paths contain spaces when ranking
  remotes.

## [0.3.7] - 2026-10-23

### Fixed

- Require the user's current-turn `/cross-review <target>` command before
  configuration preview or either cross-review start entry point. Bind expanded
  slash commands to the admitted user message and verify the calling assistant's
  parent; natural-language requests, quoted examples, prior turns, setup, and
  remembered permissions no longer authorize a new review. Existing run control
  remains available. Setup now also requires an explicit slash command.
- Require a fresh affirmative answer to the preview's dedicated startup question
  before every asynchronous or legacy start. Bind host question-tool answers to
  the exact target and resolved plan, consume each confirmation once, and reject
  missing, cancelled, stale, or mismatched confirmations even when permissions
  allow automatically. Configuration preview now requires the review target.

## [0.3.6] - 2026-10-11

### Changed

- Reject session reads above 10,000 messages with `RESPONSE_TOO_LARGE` rather
  than report an incomplete fetched tail as complete evidence. Oversized audit
  parent sessions fail the tool; oversized role sessions report a fetch error.
- Include clipped text and tool inputs in normalized and audit `truncated`
  evidence flags. Missing tool inputs do not imply truncation.

### Fixed

- Bound UTF-8 normalization work and nested tool-input traversal.
- Forward cancellation through session review and audit SDK reads, preserving
  aborts instead of treating cancelled role reads as missing evidence.

## [0.3.5] - 2026-09-14

### Fixed

- Accept both Effect- and Promise-shaped `ToolContext.ask` results in the
  cross-review consent gate so OpenCode 1.18+ hosts no longer fail with
  `Fiber.runLoop: Not a valid effect`. Promise decisions observe
  `context.abort`, so a pending approval cannot outrun cancellation. Leave
  the `@opencode-ai/plugin` pin on 1.14.49; the runtime branch, not the
  compile-time types, selects the host path.

## [0.3.4] - 2026-09-12

### Fixed

- Gate asynchronous and legacy cross-review starts on OpenCode permissions
  before creating snapshots, persisting runs, or starting child sessions.
  Supply ask defaults and execute the host's permission Effect with its
  captured context; requests identify the target, reviewer models/count,
  judge, and additional token cost. Explicit user permission overrides apply.
  Local target classification and shared-evidence checks run before the
  prompt. Legacy starts publish "preparing" metadata only after approval.
  A fiber-less host ask fails closed with an explicit runtime error.
- Restrict the cross-review workflow to explicit cross-review or independent
  multi-model review requests. Accidental skill loading in ordinary reviews
  and child sessions now exits the workflow without blocking the original
  task or incorrectly recommending plugin reinstallation.

## [0.3.3] - 2026-09-09

### Changed

- Store cross-review run manifests at `~/.open-codeasier/cross-review` and
  snapshot worktrees at
  `~/.open-codeasier/cross-review/.worktrees/<runID>/worktree`. Override the
  parent directory with `OPEN_CODEASIER_STATE_HOME`. The previous
  `XDG_STATE_HOME` / macOS Application Support / `%LOCALAPPDATA%` /
  `~/.local/state` write locations are no longer used; those roots are still
  scanned so existing runs are not orphaned, and released manifests (no live
  snapshot worktree) are moved to the new root. Parent-session judging needs
  a one-time `external_directory` allow rule for
  `~/.open-codeasier/cross-review/**`.

### Fixed

- Catch `/cross-review-audit` up with the current cross-review protocol.
  The payload now carries `cross_review_config` previews, start arguments
  (`target`, `hasEvidenceDir`, `reviewModelCount`, `judgeModel`), status
  results (`readyToFinalize`, `actionRequired` roles, stray-`timeoutAction`
  `warning`), rejected-call errors, `adapterGatherer`, `snapshot`,
  `finalStatus`, and per-role timing, timeout, retry, and bounded `error`
  fields, so timeout decisions, adapter failures, and evidence provenance can
  be graded instead of inferred.
- Stop grading a failed PR adapter as a broken evidence contract: a new
  `adapter.gather` check reports the adapter error and
  `run.evidence_contract` is `insufficient-evidence` when no reviewer was
  dispatched, including a legacy blocking persist that omitted
  `adapterGatherer`.
- Stop failing `role.prompt.tools_deny` for prompts dispatched before
  `cross_review_config` or `cross_review_audit` joined `READ_ONLY_TOOLS`. The
  check fails only when a write tool is absent or any deny key is enabled,
  and names absent primary-session-gated keys in its detail.
- Add `role.session.directory`, which verifies that snapshot-run role
  sessions are bound to the snapshot worktree, and read role sessions
  through the run and caller directories when the worktree no longer
  answers.

## [0.3.2] - 2026-09-07

### Changed

- After parent-session judging, ask whether to clean up a retained snapshot
  with `cross_review_cancel` or keep it. Do not ask at finalize, and do not
  offer reuse.

### Fixed

- List only the `.cross-review/` files that exist for a PR snapshot run in
  reviewer and judge briefs, and treat snapshot worktree language as a
  shared-context marker in `/cross-review-audit` without embedding caller
  notes.
- Recognize `PR#<n>` / `pr #<n>` / `PR <n>` as the same remote-resolved
  pull-request target as `#<n>`, and when a non-PR start lacks shared
  evidence say the target was not classified as a PR and list the accepted
  PR forms.
- Reclaim leftover cross-review snapshot worktrees on plugin load, finalize,
  and cancel, not only when a new run is created. Abandoned non-terminal
  runs whose `updatedAt` is older than 7 days are collected with the same
  best-effort retention as terminal manifests.

## [0.3.1] - 2026-09-07

### Fixed

- Refuse `install` and `init` when `~/.agents/skills/cross-review` exists and
  differs from the packaged skill, document that `install` does not update
  `~/.agents`, and print an `init` next-step to fill only one of `reviewers`
  or `reviewModels` and then run `npx open-codeasier validate <path>`.
- Launch GitHub and GitCode PR snapshot adapters with a Node.js executable
  instead of reusing `process.execPath`, so a standalone OpenCode binary no
  longer fails snapshot gathering with its own CLI help. Override the runtime
  with `OPEN_CODEASIER_NODE`. PATH discovery skips Windows `.cmd` shims and
  non-executable files.

## [0.3.0] - 2026-09-06

### Added

- Add `/cross-review-audit` and the `cross_review_audit` tool to inspect a
  parent session's owned runs through the local run-store and SDK sessions,
  reporting protocol checks and role behavior without reading OpenCode
  internal storage.
- Accept an optional `gitcodeCli` absolute path in cross-review config and
  persist it from guided setup after `npx open-codeasier detect-gitcode`
  locates gitcode-cli (PATH, then `~/miniconda3` / `~/anaconda3` including env
  `bin`/`Scripts`; `--version` output must contain `gitcode`, so a Graphviz
  `gc` is ignored). GitCode targets (`gitcode.com` URLs or remotes) fetch
  PR/Issue details with that CLI in the parent session and always pass
  `context`; GitHub fetching still uses `gh`.

### Changed

- Load project `.opencode/cross-review.json` exclusively when present, without
  reading or merging `~/.config/opencode/cross-review.json`. Global fallback
  applies only when the project file is absent. A present-but-empty project
  config, including the model-free `{}` created by `init`, is no longer
  backfilled from global; tell callers to configure reviewers in the existing
  project file or pass `--review-models`.

### Fixed

- Embed non-PR shared context up to the 1,000,000-character schema cap
  instead of silently clipping reviewer briefs (and judge briefs for
  parent-provided context) at 100,000 characters, set `warning` when
  gatherer output or an unenforced parent `context` still exceeds the
  embed limit, and tighten that budget from the tightest known
  reviewer/judge `limit.context` (4 ASCII chars/token, 1 non-ASCII
  char/token, 25% reserve) so a typical payload cannot blow a smaller
  known window. Models without `limit.context` still use the 1M schema
  cap.
- Treat never-dispatched cross-review roles as `insufficient-evidence` in
  `/cross-review-audit`, keep per-run protocol timelines attributed by
  `runID`, and let a later silent-model-replace `fail` win over an earlier
  truncated session.
- Fail `/cross-review-audit` silent-model-replace on a visible prompt-model
  mismatch even when that session is truncated, and treat cancelled/failed
  roles that never landed a prompt as `insufficient-evidence`.
- Continue gitcode-cli discovery when a PATH entry is unreadable or not a
  directory, and when listing conda env directories fails with `EPERM`, so
  `detect-gitcode` no longer crashes on those filesystem errors.
- Treat host type-default cross-review overrides (`reviewModels: []` and `0`
  for `agents`, `maxConcurrency`, and `reviewerTimeoutMs`) as omitted so they
  fall back to the loaded config instead of failing validation before it is
  applied. Truly illegal overrides still fail fast. Empty or zero values that
  still reach validation mention omitting the argument to use config. Blank
  `judgeModel` still means parent-session judging; empty `focus` is unchanged.
- Harden the asynchronous cross-review parent-session protocol. Finalize
  rejects while gathering, reviewers, the explicit judge, or a pending
  timeout decision are still active, so it cannot be used as a poll;
  `readyToFinalize` is true when reviewers are terminal, the explicit
  judge is terminal, or the run is already in a terminal phase. A
  `timeoutAction` on the poll that first observes an already-overdue
  session is applied instead of being ignored. Empty or
  whitespace-only `context` is omitted,
  including PR snapshot `notes.md`. A stray `timeoutAction` on an
  ordinary poll is ignored with a warning, including `abort` after a
  preserved session has already finished.
- Reject a non-PR `cross_review_start` or legacy `cross_review` when
  parent-session judging omits `context`, instead of dispatching
  reviewers with a warning. Read-only reviewer, gatherer, and judge
  briefs now forbid `.git/**` reads, guessed historical or host-absolute
  paths, whole-tree glob/re-read detours, and webfetch retries after
  403/404/429.

## [0.2.12] - 2026-09-04

### Added

- Preserve overdue cross-review sessions until the user explicitly chooses an
  action. Reviewers, gatherers, and judges now enter `timeout_pending` and
  return `actionRequired`; `cross_review_status` accepts `timeoutAction:
"preserve"` to extend the same session or `"abort"` to terminate it.
  Abort also stops previously preserved sessions still inside their
  extension, ambiguous preserved dispatches are redispatched instead of
  idling, the decision applies throughout `waitMs` long polling, and
  transient fetch errors no longer stick to preserved sessions.
- Add server-side waiting (`waitMs`) to `cross_review_status` long polling.
  The tool holds active runs for up to `waitMs` (0-60000ms, default 30000ms)
  without holding the run lock across sleep intervals, returning early whenever
  any reviewer or phase state changes, the run finishes waiting, or timeout
  expires. This eliminates client-side busy-polling sleep loops in the parent
  session.
- Update cross-review skill and orchestration instructions to utilize
  server-side wait in `cross_review_status` without manual client sleeps.

## [0.2.11] - 2026-09-03

### Fixed

- Reject out-of-range cross-review overrides and empty reviewer sets with an
  explicit error instead of running a 0-reviewer ghost run that finalizes as
  quorum-not-met. Tool overrides are revalidated against the config loader
  bounds even when the host skips tool-schema validation.
- Make cross-review setup write valid config shapes and validate semantically.
  Document the `reviewers` object-array versus `reviewModels` string-array
  shapes and add an `open-codeasier validate` subcommand that runs the runtime
  parser on a config file; guided setup validates the written file with it
  instead of a syntax-only JSON check.
- Resolve the no-arg `validate` path through the shared repository root
  fallback, so a linked worktree without its own config validates the same
  project file that `cross_review_start` loads instead of reporting not found.
- Surface config resolution (`config.sources` plus resolved paths) and the
  project-config fallback `warning` on `cross_review_start` and on
  `cross_review_status` when `detail` or `includeOutputs` is requested.
  Compact status polls stay unchanged. Judge-failed finalize results now
  include the same `warning` as the other terminal results.

## [0.2.10] - 2026-08-31

### Fixed

- Restrict cross-review and session-review tools to primary sessions, preventing
  child sessions from recursively invoking review workflows. The plugin also
  marks the tools as primary-only and fails closed when caller inspection is
  unavailable.
- Stop the cross-review skill from treating a glob miss on hidden
  `.opencode/` as missing project config, which caused agents to copy
  stale global models into `--review-models`. Review mode now calls
  `cross_review_start` with the target and user-supplied overrides only
  and lets the plugin resolve project, shared-worktree, and global config.

## [0.2.9] - 2026-08-15

### Changed

- Cut the token cost of the `cross_review_status` polling loop. The default
  status result is now compact (`runID`, `phase`, `quorum`, `counts`,
  `readyToFinalize`, `pollAfterMs`, and the per-reviewer text `summary`),
  omitting the full `target` and per-reviewer objects; request the full
  fields with `detail: true` or `includeOutputs: true` (`includeOutputs`
  implies `detail`), and `cross_review_finalize` still returns the complete
  candidates once. The recommended poll interval now settles to 10s while
  sessions are running, stays at 3s while the gatherer or any session is
  starting, and shortens near a session deadline, so a review that used to
  poll every 3 seconds now spends far fewer tokens on repeated status
  payloads. The bundled skill and workflow instructions direct the parent
  session to wait at least `pollAfterMs` between polls and to avoid copying
  the status payload into the conversation.

## [0.2.8] - 2026-08-14

### Added

- Gather the target context once and share it with every reviewer instead of
  letting each reviewer fetch it independently. With a configured
  `judgeModel` and no supplied `context`, cross-review runs a read-only
  gathering phase in the judge session first (reported as a `gatherer` in
  `cross_review_status`), embeds the gathered output into every reviewer
  brief, and degrades to independent fetching when gathering fails or times
  out. An optional `context` argument (collected by the parent session when
  no `judgeModel` is configured) skips the gathering phase and is embedded in
  reviewer briefs and the judge prompt. Run manifests migrate from schema
  version 1 to 2 on load.

## [0.2.7] - 2026-08-14

### Added

- Support an optional `reviewerTimeoutMs` key (5000-3600000, default 600000)
  in project and global cross-review configuration, collected during guided
  setup, so a team can pin the reviewer and judge deadline instead of passing
  `--reviewer-timeout-ms` on every invocation.

### Fixed

- Surface each reviewer's own progress in `cross_review_status` through a
  readable per-reviewer `summary` of every reviewer's and the judge's status.
- Keep cross-review setup on the destination's existing `reviewers` or
  `reviewModels` format instead of writing a conflicting `reviewers` array
  into a flat `reviewModels` config.

## [0.2.6] - 2026-08-13

### Fixed

- Fix cross-review failing all reviewers because `promptAsync` received an
  invalid message ID, and migrate legacy cross-review message IDs to valid
  ones so existing runs keep working.

## [0.2.5] - 2026-08-13

### Fixed

- Replace metadata-only cross-review progress with resumable asynchronous
  start, status, cancel, and finalize tools, including bounded reviewer
  execution, persisted child-session provenance, timeout handling, and
  two-phase explicit judging.

## [0.2.4] - 2026-08-11

### Fixed

- Keep runtime plugin and workflow asset upgrades on the same exact package
  version and scope, and print the matching runtime command after asset installs.
- Stop cross-review with versioned recovery guidance when its runtime tool is
  unavailable instead of improvising a fallback.
- Report live cross-review progress and child-session provenance through tool
  metadata so long-running reviewers and judges remain observable.
- Treat an explicitly blank `judgeModel` as parent-session judging instead of
  rejecting it as an invalid model identifier.

## [0.2.3] - 2026-08-09

### Fixed

- Restrict the `cross-reviewer` subagent to explicit code/change review and
  cross-review judging instead of routine self-checks or report verification.
- Accept nested cross-review model IDs with multiple `/` segments (e.g.
  `unraid-wg/wb/Claude-k3`) in `reviewers`, `reviewModels`, and `judgeModel`
  instead of rejecting them as malformed `provider/model` identifiers.
- Resolve the cross-review project config from the enclosing git repository
  root instead of the session working directory, so a project's local
  `.opencode/cross-review.json` is honored when a session is launched from a
  subdirectory or worktree that does not carry its own config.
- Surface a structured `configSources` (`project` and `global`, each
  `loaded` or `absent`) plus the resolved project and global paths
  in cross-review tool metadata, and prepend a `warning` field to the tool
  output when the project config was not loaded so callers can detect a
  silent fallback to the global config.

## [0.2.2] - 2026-08-08

### Fixed

- Build distributable artifacts automatically before packing or publishing so
  the CLI and server exports are included in npm packages.

## [0.2.1] - 2026-08-08

### Added

- Add an OpenCode-only `cross-review` workflow with configurable isolated
  reviewer models, bounded concurrency, quorum handling, and provenance.
- Add a read-only reviewer agent and SDK session orchestration with explicit
  model validation and tool restrictions.
- Read `cross-review` configuration from project `.opencode/cross-review.json`
  and global `~/.config/opencode/cross-review.json` so sessions only pass a
  target, with per-reviewer `focus` support and optional per-invocation
  overrides.
- Add `init [--local|--global] [project]` scaffolding (local/current-directory
  defaults) and guided OpenCode-session setup for role-oriented cross-review
  configuration without overwriting existing user files.

### Changed

- Make the cross-review initializer model-free. Guided setup now lists the
  user's connected models and recommends reviewers and a judge only from that
  discovered list before asking for confirmation.

## [0.2.0] - 2026-07-27

### Added

- Add a canonical shared workflow source and deterministic generator for
  OpenCode and Codex skills.
- Add the `/handoff` workflow for creating, updating, and resuming task handoff
  documents across agent sessions.

### Changed

- Enforce generated workflow consistency in CI and strengthen placeholder,
  frontmatter, and symlink safety validation.
- Include the handoff skill and command in packaged installation assets and
  public documentation.

## [0.1.1] - 2026-07-12

### Changed

- Lower the minimum supported OpenCode version to 1.14.49.

## [0.1.0] - 2026-07-11

### Added

- Add OpenCode-native workflow skills and commands for issue, pull request,
  release, specification, documentation, and worktree workflows.
- Add a read-only, SDK-backed session review tool.
- Add project and global installation support for packaged workflow assets.

[Unreleased]: https://github.com/codeasier/open-codeasier/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/codeasier/open-codeasier/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/codeasier/open-codeasier/compare/v0.3.8...v0.4.0
[0.3.8]: https://github.com/codeasier/open-codeasier/compare/v0.3.7...v0.3.8
[0.3.7]: https://github.com/codeasier/open-codeasier/compare/v0.3.6...v0.3.7
[0.3.6]: https://github.com/codeasier/open-codeasier/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/codeasier/open-codeasier/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/codeasier/open-codeasier/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/codeasier/open-codeasier/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/codeasier/open-codeasier/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/codeasier/open-codeasier/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/codeasier/open-codeasier/compare/v0.2.12...v0.3.0
[0.2.12]: https://github.com/codeasier/open-codeasier/compare/v0.2.11...v0.2.12
[0.2.11]: https://github.com/codeasier/open-codeasier/compare/v0.2.10...v0.2.11
[0.2.10]: https://github.com/codeasier/open-codeasier/compare/v0.2.9...v0.2.10
[0.2.9]: https://github.com/codeasier/open-codeasier/compare/v0.2.8...v0.2.9
[0.2.8]: https://github.com/codeasier/open-codeasier/compare/v0.2.7...v0.2.8
[0.2.7]: https://github.com/codeasier/open-codeasier/compare/v0.2.6...v0.2.7
[0.2.6]: https://github.com/codeasier/open-codeasier/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/codeasier/open-codeasier/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/codeasier/open-codeasier/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/codeasier/open-codeasier/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/codeasier/open-codeasier/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/codeasier/open-codeasier/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/codeasier/open-codeasier/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/codeasier/open-codeasier/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/codeasier/open-codeasier/releases/tag/v0.1.0
