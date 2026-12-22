/**
 * Swarm Review — context and diff gathering
 *
 * Epic/dependency lookup and the git diff (including untracked files) that
 * feeds the review prompt.
 */
import type { HiveAdapter } from "swarm-mail";
import { getHiveAdapter } from "../hive.js";
import { getSwarmMailProjectDirectory } from "../swarm-mail.js";
import type { DependencyInfo, DownstreamTask } from "./types.js";

/**
 * Resolve the project key for the review tools.
 *
 * `project_key` is optional on the tool surface: an explicit value wins,
 * otherwise the project directory bound to the plugin session is used, and
 * finally the process working directory.
 */
export function resolveReviewProjectKey(projectKey?: string): string {
  const explicit = projectKey?.trim();
  if (explicit !== undefined && explicit.length > 0) return explicit;
  return getSwarmMailProjectDirectory() ?? process.cwd();
}

/**
 * Get or create a HiveAdapter for a project (safe wrapper)
 */
export async function getHiveAdapterSafe(
  projectPath: string
): Promise<HiveAdapter | null> {
  try {
    return getHiveAdapter(projectPath);
  } catch {
    return null;
  }
}

/**
 * Get dependencies for a cell by querying all cells and checking their parent_id
 * Note: This is a simplified approach - a full implementation would use the dependency graph
 */
export async function getCellDependencies(
  adapter: HiveAdapter,
  projectKey: string,
  _cellId: string,
  epicId: string
): Promise<{ completed: DependencyInfo[]; downstream: DownstreamTask[] }> {
  const completedDependencies: DependencyInfo[] = [];
  const downstreamTasks: DownstreamTask[] = [];

  try {
    // Get all subtasks of the epic
    const subtasks = await adapter.queryCells(projectKey, { parent_id: epicId });

    for (const subtask of subtasks) {
      // Skip the current task
      if (subtask.id === _cellId) continue;

      // Completed tasks are potential dependencies
      if (subtask.status === "closed") {
        completedDependencies.push({
          id: subtask.id,
          title: subtask.title,
          summary: subtask.closed_reason ?? undefined,
        });
      }

      // For downstream, we'd need to check the dependency graph
      // For now, we include all non-closed tasks as potential downstream
      if (subtask.status !== "closed") {
        downstreamTasks.push({
          id: subtask.id,
          title: subtask.title,
        });
      }
    }
  } catch {
    // Continue without dependency info
  }

  return { completed: completedDependencies, downstream: downstreamTasks };
}

/**
 * Collect the git diff for the touched files.
 *
 * Per file, the newest available change wins: the working tree, then the index,
 * then the last commit that touched it. Diffing `HEAD~1` assumed the reviewed
 * work was exactly the last commit, so a worker that committed after submitting
 * (or any later commit to another file) produced an empty section and blocked
 * approval forever. Untracked files are rendered as a proper new-file patch so a
 * downstream parser still sees one section per declared file.
 */
export async function buildReviewDiff(
  projectPath: string,
  filesTouched: string[]
): Promise<string> {
  const pieces: string[] = [];
  if (filesTouched.length === 0) return "";
  const git = async (...args: string[]) => {
    const result = await Bun.$`git ${args}`.cwd(projectPath).quiet().nothrow();
    return { code: result.exitCode, out: result.stdout.toString() };
  };
  // Drop the trailing newline only: `trimEnd()` also eats a whitespace-only
  // context line, and a diff whose last context line vanished no longer matches
  // its own hunk header (the review gate rejects it as empty).
  const stripTrailingNewlines = (text: string) => text.replace(/\n+$/, "");

  for (const file of filesTouched) {
    const working = await git("diff", "--no-color", "--no-ext-diff", "HEAD", "--", file);
    if (working.code === 0 && working.out.trim().length > 0) {
      pieces.push(stripTrailingNewlines(working.out));
      continue;
    }
    const staged = await git("diff", "--no-color", "--no-ext-diff", "--cached", "HEAD", "--", file);
    if (staged.code === 0 && staged.out.trim().length > 0) {
      pieces.push(stripTrailingNewlines(staged.out));
      continue;
    }
    const sha = (await git("log", "-1", "--format=%H", "--", file)).out.trim();
    if (sha.length > 0) {
      const show = await git("show", "--no-color", "--no-ext-diff", "--format=", "--patch", sha, "--", file);
      if (show.code === 0 && show.out.trim().length > 0) {
        pieces.push(stripTrailingNewlines(show.out));
        continue;
      }
    }
    const untracked = await git("diff", "--no-color", "--no-index", "--", "/dev/null", file);
    if (untracked.out.trim().length > 0) {
      // `--no-index /dev/null` names the section `a/dev/null b/<file>`; rewrite
      // the header so it reads as the new file it is.
      pieces.push(
        stripTrailingNewlines(untracked.out)
          .replace(/^diff --git a\/dev\/null b\/.+$/m, `diff --git a/${file} b/${file}`),
      );
    }
  }

  return pieces.join("\n");
}

