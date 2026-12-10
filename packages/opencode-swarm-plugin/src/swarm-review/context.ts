/**
 * Swarm Review — context and diff gathering
 *
 * Epic/dependency lookup and the git diff (including untracked files) that
 * feeds the review prompt.
 */
import type { HiveAdapter } from "swarm-mail";
import { getHiveAdapter } from "../hive.js";
import type { DependencyInfo, DownstreamTask } from "./types.js";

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
 * Tries the last commit first, then the index, and finally appends the contents
 * of untracked (new) files so a fresh file is still visible to the reviewer.
 */
export async function buildReviewDiff(
  projectPath: string,
  filesTouched: string[]
): Promise<string> {
  let diff = "";
  if (filesTouched.length === 0) return diff;

  try {
    const diffResult = await Bun.$`git diff HEAD~1 -- ${filesTouched}`
      .cwd(projectPath)
      .quiet()
      .nothrow();

    if (diffResult.exitCode === 0) {
      diff = diffResult.stdout.toString();
    } else {
      // Try staged diff
      const stagedResult = await Bun.$`git diff --cached -- ${filesTouched}`
        .cwd(projectPath)
        .quiet()
        .nothrow();
      diff = stagedResult.stdout.toString();
    }
  } catch {
    // Git diff failed, continue without it
  }

  // Include untracked (new) file contents in the review diff
  try {
    const { execSync } = await import("child_process");
    const untracked: string[] = [];
    for (const f of filesTouched) {
      try {
        execSync(`git ls-files --error-unmatch ${JSON.stringify(f)}`, {
          cwd: projectPath,
          stdio: "ignore",
        });
      } catch {
        untracked.push(f);
      }
    }
    if (untracked.length > 0) {
      let extra = "\\n\\n--- Untracked (new) files ---\\n";
      for (const f of untracked) {
        try {
          const fs = await import("node:fs");
          const path = await import("node:path");
          const full = path.join(projectPath, f);
          const content = fs.readFileSync(full, "utf-8");
          extra += `\\n### ${f}\\n${content}\\n`;
        } catch {}
      }
      diff += extra;
    }
  } catch {}

  return diff;
}
