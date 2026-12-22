import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { gitcodeMergeRequest } from "../pr-target.js";
import {
  defaultRunCommand,
  materializePrSnapshot,
  parseAdapterFlags,
  parsePrViewJson,
  PR_VIEW_JSON_FIELDS,
  prViewTarget,
  type CommandRunner,
} from "./common.js";

export function gitcodeSetupGuidance(cliPath: string | undefined): string {
  if (cliPath === undefined)
    return "gitcode-cli is not configured. Install it from https://github.com/codeasier/gitcode-cli or run `/cross-review setup`, then set `gitcodeCli` to its absolute path in the cross-review config.";
  if (cliPath.trim().length === 0)
    return "`gitcodeCli` must be an absolute path to the gitcode-cli executable; got an empty value.";
  return `\`gitcodeCli\` must be an absolute path to the gitcode-cli executable; got ${JSON.stringify(cliPath)}. Install from https://github.com/codeasier/gitcode-cli or run \`/cross-review setup\`.`;
}

export async function runGitcodePrSnapshot(
  argv: string[],
  gitcodeCli: string | undefined,
  runCommand: CommandRunner = defaultRunCommand,
): Promise<{ exitCode: number; stderr?: string }> {
  const parsed = parseAdapterFlags(argv);
  if (!parsed.ok) return { exitCode: 2, stderr: parsed.error };
  const { repo, target, worktree, snapshot, notes } = parsed.flags;

  // Fail before any git mutation when the CLI is missing, relative, or empty.
  if (
    gitcodeCli === undefined ||
    gitcodeCli.trim().length === 0 ||
    !isAbsolute(gitcodeCli)
  )
    return { exitCode: 1, stderr: gitcodeSetupGuidance(gitcodeCli) };

  let rawView: string;
  try {
    const view = await runCommand(
      gitcodeCli,
      [
        "pr",
        "view",
        gitcodeMergeRequest(target) ?? prViewTarget(target),
        "--json",
        PR_VIEW_JSON_FIELDS,
      ],
      { cwd: repo },
    );
    rawView = view.stdout;
  } catch (error) {
    return {
      exitCode: 1,
      stderr: `gitcode-cli pr view failed for ${target}: ${commandError(error)}`,
    };
  }

  let view;
  try {
    view = parsePrViewJson(rawView, "gitcode-cli pr view");
  } catch (error) {
    return { exitCode: 1, stderr: (error as Error).message };
  }

  const result = await materializePrSnapshot({
    forge: "gitcode",
    repo,
    worktree,
    snapshot,
    target,
    ...(notes === undefined ? {} : { notes }),
    view,
    headFetchRefs: [
      `refs/pull/${view.number}/head`,
      `refs/merge-requests/${view.number}/head`,
      view.headRefName,
      view.baseRefName,
    ],
    runCommand,
  });
  if (!result.ok) return { exitCode: 1, stderr: result.error };
  return { exitCode: 0 };
}

function commandError(error: unknown) {
  if (error instanceof Error) {
    const stderr = (error as { stderr?: string }).stderr;
    return stderr === undefined || stderr.length === 0
      ? error.message
      : stderr.trim();
  }
  return String(error);
}

// pathToFileURL handles Windows drive letters (`C:\...`) where a manual
// `file://` + path join would parse the drive as a URL host.
if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const result = await runGitcodePrSnapshot(
    process.argv.slice(2),
    process.env.GITCODE_CLI_PATH,
  );
  if (result.exitCode !== 0) {
    process.stderr.write(`${result.stderr ?? "GitCode PR snapshot failed"}\n`);
    process.exit(result.exitCode);
  }
}
