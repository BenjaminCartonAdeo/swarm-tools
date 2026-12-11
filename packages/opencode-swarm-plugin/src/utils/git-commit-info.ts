import { execSync } from "child_process";

export interface GitCommitInfo {
  sha: string;
  message: string;
  branch: string;
  /** Commit timestamp in epoch milliseconds. 0 when unknown (explicit foreign SHA). */
  committedAt: number;
}

/**
 * Get current git commit info. Returns null if not in a git repo or on error.
 */
export function getGitCommitInfo(cwd?: string): GitCommitInfo | null {
  try {
    const opts = { cwd, encoding: "utf-8" as const, timeout: 5000 };
    const sha = execSync("git rev-parse HEAD", opts).trim();
    const message = execSync("git log -1 --format=%s", opts).trim();
    const branch = execSync("git rev-parse --abbrev-ref HEAD", opts).trim();
    const committedAtSeconds = Number.parseInt(
      execSync("git log -1 --format=%ct", opts).trim(),
      10,
    );
    const committedAt = Number.isFinite(committedAtSeconds)
      ? committedAtSeconds * 1000
      : 0;
    return { sha, message, branch, committedAt };
  } catch {
    return null;
  }
}

export interface AttributeCommitInput {
  /** SHA explicitly provided by the caller (trusted as-is). */
  explicit?: string;
  /** Current HEAD as detected from the repository, if any. */
  head?: GitCommitInfo;
  /** When the task started, in epoch milliseconds. */
  startTime?: number;
  /** Branch supplied by the caller for an explicit foreign SHA. */
  branch?: string;
  /** Repository directory used to look up an explicit foreign SHA's message. */
  cwd?: string;
  /**
   * Resolves a foreign commit's subject line. Defaults to a git lookup;
   * tests and offline callers can inject a deterministic implementation.
   */
  lookupMessage?: (sha: string, cwd?: string) => string;
}

const SHA_PATTERN = /^[0-9a-f]{4,64}$/i;

/**
 * Reads the subject line of a commit that is not HEAD.
 *
 * Never attributes HEAD's branch: only the message is looked up. An invalid
 * SHA or a failed lookup leaves the message empty rather than failing the run.
 */
function lookupCommitMessage(sha: string, cwd?: string): string {
  if (!SHA_PATTERN.test(sha)) return "";
  try {
    return execSync(`git log -1 --format=%s ${sha}`, {
      cwd,
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

/**
 * Decide which commit, if any, belongs to a completed task.
 *
 * An explicit SHA always wins. Otherwise HEAD is attributed only when it was
 * created at or after the task start, so a pre-existing release commit is not
 * reported as work done by the task. With no start time there is no way to
 * prove HEAD is foreign, so it is attributed (backward compatible).
 *
 * @returns the attributed commit, or undefined when none can be attributed.
 */
export function attributeCommit(
  input: AttributeCommitInput,
): GitCommitInfo | undefined {
  const explicit = input.explicit?.trim();
  if (explicit) {
    if (input.head && input.head.sha === explicit) {
      return input.head;
    }
    const lookup = input.lookupMessage ?? lookupCommitMessage;
    return {
      sha: explicit,
      message: lookup(explicit, input.cwd),
      branch: input.branch?.trim() ?? "",
      committedAt: 0,
    };
  }

  if (!input.head) {
    return undefined;
  }

  if (input.startTime === undefined) {
    return input.head;
  }

  return input.head.committedAt >= input.startTime ? input.head : undefined;
}
