/**
 * Swarm Worktree Isolation Module
 *
 * Provides git worktree-based isolation for parallel swarm workers.
 * Each worker gets their own worktree at a shared start commit,
 * preventing file conflicts without needing reservations.
 *
 * Key features:
 * - Create worktrees at specific commits (swarm start point)
 * - Checkpoint WIP work before destructive operations (refs retained 30 days)
 * - Cherry-pick commits back to main branch
 * - Clean up worktrees on completion or abort (guarded against losing work)
 * - List active worktrees for a project
 *
 * Credit: Patterns inspired by https://github.com/nexxeln/opencode-config
 */

import { tool } from "@opencode-ai/plugin";
import { z } from "zod";
import { join } from "node:path";
import { existsSync } from "node:fs";

// ============================================================================
// Types
// ============================================================================

/**
 * Worktree info returned by git worktree list
 */
export interface WorktreeInfo {
  task_id: string;
  path: string;
  commit: string;
  branch?: string;
  created_at?: string;
}

/**
 * Result of worktree operations
 */
export interface WorktreeResult {
  success: boolean;
  worktree_path?: string;
  task_id?: string;
  error?: string;
  /** Machine-readable failure reason (e.g. worktree_removal_failed) */
  error_code?: string;
  created_at_commit?: string;
  merged_commit?: string;
  removed_path?: string;
  removed_count?: number;
  already_removed?: boolean;
  conflicting_files?: string[];
  /** Checkpoint ref created/updated by a checkpoint operation */
  checkpoint_ref?: string;
  /** Commit the checkpoint ref points at */
  checkpoint_commit?: string;
  /** True when the checkpoint committed uncommitted changes */
  checkpoint_created?: boolean;
  /** Whether the worktree had uncommitted changes when inspected */
  dirty?: boolean;
  /** Worktrees that block cleanup_all (dirty without checkpoint) */
  blocked?: Array<{ task_id: string; path: string; reason: string }>;
  /** Worktree removals that failed */
  failures?: Array<{ path: string; error: string }>;
}

/**
 * Result of a worktree checkpoint operation
 */
export interface CheckpointResult {
  success: boolean;
  task_id?: string;
  worktree_path?: string;
  checkpoint_ref?: string;
  checkpoint_commit?: string;
  checkpoint_created?: boolean;
  dirty?: boolean;
  error?: string;
}

/**
 * Options for the destructive resetToStartCommit operation
 */
export interface ResetToStartCommitOptions {
  /** Explicit confirmation - required, the reset is destructive */
  confirm?: boolean;
  /** Only accept checkpoints for this cell (defaults to any checkpoint) */
  checkpointCell?: string;
}

// ============================================================================
// Constants
// ============================================================================

/**
 * Directory where worktrees are stored
 */
const WORKTREE_DIR = ".swarm/worktrees";

/**
 * Git ref namespace for worktree checkpoints.
 *
 * Checkpoint refs use the shape `refs/swarmx/checkpoints/<cell>/<attempt>` and
 * keep WIP commits reachable after a worktree is removed. They are retained
 * for 30 days, then may be pruned by maintenance tooling
 * (`git for-each-ref --format='%(refname)' refs/swarmx/checkpoints`).
 */
const CHECKPOINT_REF_PREFIX = "refs/swarmx/checkpoints";

/**
 * Git ref namespace recording the worktree commit last merged into main.
 * Cleanup uses it to prove a worktree HEAD was already integrated.
 */
const MERGED_REF_PREFIX = "refs/swarmx/merged";

/**
 * Checkpoint refs are retained for 30 days before maintenance may prune them.
 */
export const CHECKPOINT_RETENTION_DAYS = 30;

/**
 * Get the worktree path for a task
 */
function getWorktreePath(projectPath: string, taskId: string): string {
  // Sanitize task ID for filesystem
  const safeTaskId = taskId.replace(/[^a-zA-Z0-9.-]/g, "_");
  return join(projectPath, WORKTREE_DIR, safeTaskId);
}

/**
 * Parse task ID from worktree path
 */
function parseTaskIdFromPath(worktreePath: string): string | null {
  const parts = worktreePath.split("/");
  const worktreesIdx = parts.indexOf("worktrees");
  if (worktreesIdx >= 0 && worktreesIdx < parts.length - 1) {
    return parts[worktreesIdx + 1];
  }
  return null;
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Check if a path is a git repository
 */
async function isGitRepo(path: string): Promise<boolean> {
  const result = await Bun.$`git -C ${path} rev-parse --git-dir`
    .quiet()
    .nothrow();
  return result.exitCode === 0;
}

/**
 * Check if there are uncommitted changes
 */
async function hasUncommittedChanges(path: string): Promise<boolean> {
  const result = await Bun.$`git -C ${path} status --porcelain`.quiet().nothrow();
  if (result.exitCode !== 0) return true; // Assume dirty if can't check
  return result.stdout.toString().trim().length > 0;
}

/**
 * Get current HEAD commit
 */
async function getCurrentCommit(path: string): Promise<string | null> {
  const result = await Bun.$`git -C ${path} rev-parse HEAD`.quiet().nothrow();
  if (result.exitCode !== 0) return null;
  return result.stdout.toString().trim();
}

/**
 * Get commits in worktree since start_commit
 */
async function getWorktreeCommits(
  worktreePath: string,
  startCommit: string,
): Promise<string[]> {
  const result =
    await Bun.$`git -C ${worktreePath} log --format=%H ${startCommit}..HEAD`
      .quiet()
      .nothrow();
  if (result.exitCode !== 0) return [];
  return result.stdout
    .toString()
    .trim()
    .split("\n")
    .filter((c: string) => c.length > 0);
}

/**
 * Ensure worktree directory exists
 */
async function ensureWorktreeDir(projectPath: string): Promise<void> {
  const worktreeDir = join(projectPath, WORKTREE_DIR);
  await Bun.$`mkdir -p ${worktreeDir}`.quiet().nothrow();
}

/**
 * Sanitize a value so it is a valid single git ref path segment.
 */
function sanitizeRefSegment(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[\s~^:?*[\]\\]+/g, "_")
    .replace(/\.\.+/g, "_")
    .replace(/@\{/g, "_")
    .replace(/\/+/g, "_")
    .replace(/\.lock$/i, "_lock")
    .replace(/^[.\/-]+/, "_")
    .replace(/[.\/]+$/, "_");
  return sanitized.length > 0 ? sanitized : "unknown";
}

/**
 * Checkpoint ref for a cell attempt:
 * refs/swarmx/checkpoints/<cell>/<attempt>
 */
function getCheckpointRef(cell: string, attempt: number): string {
  return `${CHECKPOINT_REF_PREFIX}/${sanitizeRefSegment(cell)}/${attempt}`;
}

/**
 * Ref recording the last merged worktree commit for a task
 */
function getMergedRef(taskId: string): string {
  return `${MERGED_REF_PREFIX}/${sanitizeRefSegment(taskId)}`;
}

/**
 * List refs under a prefix
 */
async function listRefs(repoPath: string, prefix: string): Promise<string[]> {
  const result =
    await Bun.$`git -C ${repoPath} for-each-ref "--format=%(refname)" ${prefix}`
      .quiet()
      .nothrow();
  if (result.exitCode !== 0) return [];
  return result.stdout
    .toString()
    .trim()
    .split("\n")
    .filter((ref: string) => ref.length > 0);
}

/**
 * Resolve a ref to a commit SHA, or null if it does not exist
 */
async function resolveRef(
  repoPath: string,
  ref: string,
): Promise<string | null> {
  const result =
    await Bun.$`git -C ${repoPath} rev-parse --verify --quiet ${ref}`
      .quiet()
      .nothrow();
  if (result.exitCode !== 0) return null;
  return result.stdout.toString().trim();
}

/**
 * Resolve every checkpoint commit recorded for a cell (all attempts)
 */
async function checkpointCommitsForCell(
  repoPath: string,
  cell: string,
): Promise<string[]> {
  const refs = await listRefs(
    repoPath,
    `${CHECKPOINT_REF_PREFIX}/${sanitizeRefSegment(cell)}/`,
  );
  const commits: string[] = [];
  for (const ref of refs) {
    const commit = await resolveRef(repoPath, ref);
    if (commit) commits.push(commit);
  }
  return commits;
}

/**
 * Check whether ancestor is an ancestor of descendant
 */
async function isAncestor(
  repoPath: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const result =
    await Bun.$`git -C ${repoPath} merge-base --is-ancestor ${ancestor} ${descendant}`
      .quiet()
      .nothrow();
  return result.exitCode === 0;
}

/**
 * Whether a checkpoint covers a worktree's current HEAD.
 *
 * A checkpoint covers the worktree when its commit is HEAD itself or a
 * descendant of HEAD: everything reachable from HEAD is contained in the
 * checkpoint. A checkpoint taken before later commits does not cover them.
 */
export async function checkpointCoversWorktree(
  repoPath: string,
  checkpointCommit: string | null | undefined,
  worktreeHead: string | null | undefined,
): Promise<boolean> {
  if (!checkpointCommit || !worktreeHead) return false;
  if (checkpointCommit === worktreeHead) return true;
  return isAncestor(repoPath, worktreeHead, checkpointCommit);
}

/**
 * Options for the shared removal guard.
 */
export interface RemovalRefusalOptions {
  /** Absolute path to the main project repository */
  projectPath: string;
  taskId: string;
  /** Worktree directory that would be removed */
  worktreePath: string;
  /** Current worktree HEAD (null when it cannot be resolved) */
  worktreeHead: string | null;
  /** Whether the worktree has uncommitted changes */
  dirty: boolean;
  /** Commit recorded by swarm_worktree_merge, if any */
  mergedCommit?: string | null;
  /** Commits of the checkpoint refs that may cover this worktree */
  checkpointCommits?: string[];
  /** Explicit consent to discard work (a covering checkpoint is still required) */
  discard?: boolean;
}

/**
 * Shared guard for worktree removal, used by single cleanup and cleanup_all.
 *
 * Returns the refusal to report, or null when removal is safe:
 * - dirty worktrees are refused without discard:true
 * - discarding a dirty worktree requires a checkpoint covering its HEAD
 * - a worktree whose HEAD advanced past the merged commit is refused
 *   without a covering checkpoint (or discard:true)
 * - a worktree holding commits absent from main is refused without a
 *   covering checkpoint (or discard:true)
 */
export async function removalRefusal(
  options: RemovalRefusalOptions,
): Promise<WorktreeResult | null> {
  const { projectPath, taskId, worktreePath, worktreeHead, dirty } = options;

  let checkpointCovers = false;
  for (const commit of options.checkpointCommits ?? []) {
    if (await checkpointCoversWorktree(projectPath, commit, worktreeHead)) {
      checkpointCovers = true;
      break;
    }
  }

  if (dirty && !options.discard) {
    return {
      success: false,
      task_id: taskId,
      worktree_path: worktreePath,
      error_code: "worktree_dirty",
      error: `Refusing to remove dirty worktree ${worktreePath}: commit, checkpoint, or pass discard:true`,
    };
  }

  if (dirty && options.discard && !checkpointCovers) {
    return {
      success: false,
      task_id: taskId,
      worktree_path: worktreePath,
      error_code: "checkpoint_required",
      error: `Refusing to discard uncheckpointed work in ${worktreePath}: run swarm_worktree_checkpoint first`,
    };
  }

  // A clean worktree may only be removed when HEAD was merged (or the caller
  // explicitly checkpoints/discards).
  if (
    !dirty &&
    options.mergedCommit &&
    worktreeHead !== options.mergedCommit &&
    !checkpointCovers &&
    !options.discard
  ) {
    return {
      success: false,
      task_id: taskId,
      worktree_path: worktreePath,
      error_code: "head_mismatch",
      error: `Refusing to remove ${worktreePath}: HEAD ${shortCommit(worktreeHead)} does not match merged commit ${shortCommit(options.mergedCommit)} - checkpoint or pass discard:true`,
    };
  }

  // No recorded merge: refuse when the worktree holds commits absent from main.
  if (!dirty && !options.mergedCommit && worktreeHead) {
    const mainHead = await getCurrentCommit(projectPath);
    const alreadyInMain = mainHead
      ? await isAncestor(projectPath, worktreeHead, mainHead)
      : false;
    if (!alreadyInMain && !checkpointCovers && !options.discard) {
      return {
        success: false,
        task_id: taskId,
        worktree_path: worktreePath,
        error_code: "unmerged_commits",
        error: `Refusing to remove ${worktreePath}: it has commits not merged into main - merge, checkpoint, or pass discard:true`,
      };
    }
  }

  return null;
}

/**
 * Short commit for error messages
 */
function shortCommit(commit: string | null): string {
  return commit ? commit.slice(0, 7) : "unknown";
}

// ============================================================================
// Tool Definitions
// ============================================================================

/**
 * Create a git worktree for a task
 *
 * Creates an isolated worktree at the specified start commit.
 * Workers operate in their worktree without affecting main branch.
 */
export const swarm_worktree_create = tool({
  description:
    "Create a git worktree for isolated task execution. Worker operates in worktree, not main branch.",
  args: {
    project_path: z.string().describe("Absolute path to project root"),
    task_id: z.string().describe("Task/bead ID (e.g., bd-abc123.1)"),
    start_commit: z
      .string()
      .describe("Commit SHA to create worktree at (swarm start point)"),
  },
  async execute(args): Promise<string> {
    // Validate git repo
    if (!(await isGitRepo(args.project_path))) {
      const result: WorktreeResult = {
        success: false,
        error: `${args.project_path} is not a git repository`,
      };
      return JSON.stringify(result, null, 2);
    }

    // Check if worktree already exists
    const worktreePath = getWorktreePath(args.project_path, args.task_id);
    const exists = existsSync(worktreePath);
    if (exists) {
      const result: WorktreeResult = {
        success: false,
        error: `Worktree already exists for task ${args.task_id}`,
        worktree_path: worktreePath,
      };
      return JSON.stringify(result, null, 2);
    }

    // Ensure worktree directory exists
    await ensureWorktreeDir(args.project_path);

    // Create worktree at start_commit with detached HEAD
    // Using detached HEAD avoids branch conflicts between workers
    const createResult =
      await Bun.$`git -C ${args.project_path} worktree add --detach ${worktreePath} ${args.start_commit}`
        .quiet()
        .nothrow();

    if (createResult.exitCode !== 0) {
      const result: WorktreeResult = {
        success: false,
        error: `Failed to create worktree: ${createResult.stderr.toString()}`,
      };
      return JSON.stringify(result, null, 2);
    }

    const result: WorktreeResult = {
      success: true,
      worktree_path: worktreePath,
      task_id: args.task_id,
      created_at_commit: args.start_commit,
    };
    return JSON.stringify(result, null, 2);
  },
});

/**
 * Checkpoint a worktree's current state before a destructive operation.
 *
 * When the worktree has uncommitted changes they are committed as
 * `swarmx: wip <cell> attempt <n>`, then the checkpoint ref
 * `refs/swarmx/checkpoints/<cell>/<attempt>` is pointed at HEAD. When the
 * worktree is clean the ref is still created (at HEAD) so destructive
 * operations have an explicit recovery point. Checkpoint refs are retained
 * for 30 days.
 *
 * Callers must not submit, merge, clean up or reset a worktree unless this
 * returns success.
 */
export async function createWorktreeCheckpoint(
  projectPath: string,
  taskId: string,
  options: { cell?: string; attempt?: number } = {},
): Promise<CheckpointResult> {
  const worktreePath = getWorktreePath(projectPath, taskId);

  if (!existsSync(worktreePath)) {
    return {
      success: false,
      task_id: taskId,
      error: `Worktree not found for task ${taskId}`,
    };
  }

  const cell = options.cell ?? taskId;
  const attempt = options.attempt ?? 1;
  const checkpointRef = getCheckpointRef(cell, attempt);
  const dirty = await hasUncommittedChanges(worktreePath);

  if (dirty) {
    const addResult = await Bun.$`git -C ${worktreePath} add -A`
      .quiet()
      .nothrow();
    if (addResult.exitCode !== 0) {
      return {
        success: false,
        task_id: taskId,
        worktree_path: worktreePath,
        dirty,
        error: `Failed to stage WIP changes: ${addResult.stderr.toString()}`,
      };
    }

    const message = `swarmx: wip ${cell} attempt ${attempt}`;
    const commitResult =
      await Bun.$`git -C ${worktreePath} commit -m ${message}`.quiet().nothrow();
    if (commitResult.exitCode !== 0) {
      return {
        success: false,
        task_id: taskId,
        worktree_path: worktreePath,
        dirty,
        error: `Failed to commit WIP changes: ${commitResult.stderr.toString()}`,
      };
    }
  }

  const head = await getCurrentCommit(worktreePath);
  if (!head) {
    return {
      success: false,
      task_id: taskId,
      worktree_path: worktreePath,
      dirty,
      error: "Could not resolve worktree HEAD",
    };
  }

  const updateResult =
    await Bun.$`git -C ${worktreePath} update-ref ${checkpointRef} ${head}`
      .quiet()
      .nothrow();
  if (updateResult.exitCode !== 0) {
    return {
      success: false,
      task_id: taskId,
      worktree_path: worktreePath,
      dirty,
      error: `Failed to create checkpoint ref ${checkpointRef}: ${updateResult.stderr.toString()}`,
    };
  }

  return {
    success: true,
    task_id: taskId,
    worktree_path: worktreePath,
    checkpoint_ref: checkpointRef,
    checkpoint_commit: head,
    checkpoint_created: dirty,
    dirty,
  };
}

/**
 * Checkpoint a worktree before merge/cleanup/reset
 *
 * Commits WIP changes and creates a recovery ref. Checkpoint refs are
 * retained for 30 days.
 */
export const swarm_worktree_checkpoint = tool({
  description:
    "Checkpoint a worktree before merge/cleanup/reset: commits WIP changes as `swarmx: wip <cell> attempt <n>` and creates ref refs/swarmx/checkpoints/<cell>/<attempt>. Checkpoint refs are retained for 30 days. Submission only proceeds after a successful checkpoint.",
  args: {
    project_path: z.string().describe("Absolute path to project root"),
    task_id: z.string().describe("Task/bead ID whose worktree to checkpoint"),
    cell: z
      .string()
      .optional()
      .describe(
        "Cell ID used in the checkpoint ref and WIP commit message (defaults to task_id)",
      ),
    attempt: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Attempt number used in the checkpoint ref and WIP commit message (defaults to 1)",
      ),
  },
  async execute(args): Promise<string> {
    const result = await createWorktreeCheckpoint(
      args.project_path,
      args.task_id,
      { cell: args.cell, attempt: args.attempt },
    );
    return JSON.stringify(result, null, 2);
  },
});

/**
 * Merge (cherry-pick) commits from worktree back to main
 *
 * After worker completes, cherry-pick their commits to main branch.
 * This integrates the isolated work back into the shared codebase.
 */
export const swarm_worktree_merge = tool({
  description:
    "Cherry-pick commits from worktree back to main branch. Call after worker completes.",
  args: {
    project_path: z.string().describe("Absolute path to project root"),
    task_id: z.string().describe("Task/bead ID"),
    start_commit: z
      .string()
      .optional()
      .describe("Original start commit (to find new commits)"),
  },
  async execute(args): Promise<string> {
    const worktreePath = getWorktreePath(args.project_path, args.task_id);

    // Check worktree exists
    const exists = existsSync(worktreePath);
    if (!exists) {
      const result: WorktreeResult = {
        success: false,
        error: `Worktree not found for task ${args.task_id}`,
      };
      return JSON.stringify(result, null, 2);
    }

    // Uncommitted work would be lost by cherry-picking only commits.
    if (await hasUncommittedChanges(worktreePath)) {
      const result: WorktreeResult = {
        success: false,
        task_id: args.task_id,
        worktree_path: worktreePath,
        error_code: "worktree_dirty",
        error:
          "Worktree has uncommitted changes - run swarm_worktree_checkpoint (or commit) before merging",
      };
      return JSON.stringify(result, null, 2);
    }

    // Get start commit if not provided (from worktree's initial commit)
    let startCommit = args.start_commit;
    if (!startCommit) {
      // Try to get from worktree metadata or use merge-base
      const mergeBaseResult =
        await Bun.$`git -C ${args.project_path} merge-base HEAD ${worktreePath}`
          .quiet()
          .nothrow();
      if (mergeBaseResult.exitCode === 0) {
        startCommit = mergeBaseResult.stdout.toString().trim();
      }
    }

    if (!startCommit) {
      const result: WorktreeResult = {
        success: false,
        error: "Could not determine start commit for cherry-pick",
      };
      return JSON.stringify(result, null, 2);
    }

    // Get commits in worktree since start
    const commits = await getWorktreeCommits(worktreePath, startCommit);

    if (commits.length === 0) {
      const result: WorktreeResult = {
        success: false,
        error: `Worktree has no commits since ${startCommit.slice(0, 7)}`,
      };
      return JSON.stringify(result, null, 2);
    }

    // Cherry-pick commits in order (oldest first)
    const reversedCommits = commits.reverse();

    for (const commit of reversedCommits) {
      const cherryResult =
        await Bun.$`git -C ${args.project_path} cherry-pick ${commit}`
          .quiet()
          .nothrow();

      if (cherryResult.exitCode !== 0) {
        // Check if it's a conflict
        const stderr = cherryResult.stderr.toString();
        if (stderr.includes("conflict") || stderr.includes("CONFLICT")) {
          // Get conflicting files
          const statusResult =
            await Bun.$`git -C ${args.project_path} status --porcelain`
              .quiet()
              .nothrow();
          const conflictingFiles = statusResult.stdout
            .toString()
            .split("\n")
            .filter((line: string) => line.startsWith("UU") || line.startsWith("AA"))
            .map((line: string) => line.slice(3).trim());

          // Abort the cherry-pick
          await Bun.$`git -C ${args.project_path} cherry-pick --abort`
            .quiet()
            .nothrow();

          const result: WorktreeResult = {
            success: false,
            error: `Merge conflict during cherry-pick of ${commit.slice(0, 7)}`,
            conflicting_files: conflictingFiles,
          };
          return JSON.stringify(result, null, 2);
        }

        const result: WorktreeResult = {
          success: false,
          error: `Failed to cherry-pick ${commit.slice(0, 7)}: ${stderr}`,
        };
        return JSON.stringify(result, null, 2);
      }
    }

    // The worktree HEAD that was merged. Cleanup requires HEAD to match this
    // (or an explicit checkpoint/discard) before removing the worktree.
    const worktreeHead = await getCurrentCommit(worktreePath);
    if (!worktreeHead) {
      const result: WorktreeResult = {
        success: false,
        task_id: args.task_id,
        error: "Could not resolve worktree HEAD after merge",
      };
      return JSON.stringify(result, null, 2);
    }

    // Record the merged HEAD so cleanup can prove it is safe to remove.
    const refResult = await Bun.$`git -C ${args.project_path} update-ref ${getMergedRef(args.task_id)} ${worktreeHead}`
      .quiet()
      .nothrow();
    if (refResult.exitCode !== 0) {
      const result: WorktreeResult = {
        success: false,
        error_code: "merged_ref_write_failed",
        task_id: args.task_id,
        worktree_path: worktreePath,
        merged_commit: worktreeHead,
        error: `Cherry-picks applied but the merged ref could not be written: ${refResult.stderr.toString().trim()}. Run swarm_worktree_checkpoint then cleanup, or create the ref with git update-ref.`,
      };
      return JSON.stringify(result, null, 2);
    }

    const result: WorktreeResult = {
      success: true,
      task_id: args.task_id,
      worktree_path: worktreePath,
      merged_commit: worktreeHead,
    };
    return JSON.stringify(result, null, 2);
  },
});

/**
 * Clean up a worktree
 *
 * Removes the worktree directory and git tracking. Guarded so unmerged or
 * uncommitted work is never silently lost:
 * - a dirty worktree is refused unless discard:true AND a checkpoint ref exists
 * - a clean worktree whose HEAD differs from the merged commit is refused
 *   unless a checkpoint exists or discard:true
 * - cleanup_all requires force:true and a checkpoint for every dirty worktree
 * - a failed `git worktree remove` returns worktree_removal_failed with the
 *   path; there is no silent `rm -rf` fallback (force:true must be explicit)
 *
 * Checkpoint refs (refs/swarmx/checkpoints/<cell>/<attempt>) are retained for
 * 30 days so discarded work can still be recovered.
 */
export const swarm_worktree_cleanup = tool({
  description:
    "Remove a worktree after completion or abort. Idempotent, but refuses to lose uncommitted/unmerged work: dirty worktrees need discard:true AND a checkpoint; cleanup_all needs force:true and checkpoints for dirty worktrees. Checkpoint refs are retained for 30 days.",
  args: {
    project_path: z.string().describe("Absolute path to project root"),
    task_id: z.string().optional().describe("Task/bead ID to clean up"),
    cleanup_all: z
      .boolean()
      .optional()
      .describe("Remove all worktrees for this project (requires force:true)"),
    force: z
      .boolean()
      .optional()
      .describe(
        "Explicitly allow forceful removal (required for cleanup_all; retries git worktree remove with --force)",
      ),
    discard: z
      .boolean()
      .optional()
      .describe(
        "Discard uncommitted work - only allowed when a checkpoint ref exists",
      ),
    merged_commit: z
      .string()
      .optional()
      .describe(
        "Commit returned by swarm_worktree_merge. Cleanup requires worktree HEAD to match it unless a checkpoint exists or discard:true",
      ),
    checkpoint_cell: z
      .string()
      .optional()
      .describe(
        "Cell ID used to find checkpoint refs (defaults to task_id)",
      ),
  },
  async execute(args): Promise<string> {
    if (args.cleanup_all) {
      if (!args.force) {
        const result: WorktreeResult = {
          success: false,
          error_code: "cleanup_all_requires_force",
          error: "cleanup_all requires force:true",
        };
        return JSON.stringify(result, null, 2);
      }

      // List and remove all worktrees
      const listResult =
        await Bun.$`git -C ${args.project_path} worktree list --porcelain`
          .quiet()
          .nothrow();

      if (listResult.exitCode !== 0) {
        const result: WorktreeResult = {
          success: false,
          error: `Failed to list worktrees: ${listResult.stderr.toString()}`,
        };
        return JSON.stringify(result, null, 2);
      }

      // Parse worktree list
      const output = listResult.stdout.toString();
      const worktreeDir = join(args.project_path, WORKTREE_DIR);
      const worktrees = output
        .split("\n\n")
        .filter((block: string) => block.includes(worktreeDir))
        .map((block: string) => {
          const pathMatch = block.match(/^worktree (.+)$/m);
          return pathMatch ? pathMatch[1] : null;
        })
        .filter((p: string | null): p is string => p !== null);

      // Every worktree must pass the same guard as single cleanup: dirty work
      // needs a covering checkpoint, unmerged commits need a covering
      // checkpoint. force:true only bypasses git's own refusal.
      const blocked: Array<{
        task_id: string;
        path: string;
        reason: string;
      }> = [];
      for (const wt of worktrees) {
        const parsedTaskId = parseTaskIdFromPath(wt) ?? wt;
        const cell = args.checkpoint_cell ?? parsedTaskId;
        const refusal = await removalRefusal({
          projectPath: args.project_path,
          taskId: parsedTaskId,
          worktreePath: wt,
          worktreeHead: await getCurrentCommit(wt),
          dirty: await hasUncommittedChanges(wt),
          mergedCommit: await resolveRef(
            args.project_path,
            getMergedRef(parsedTaskId),
          ),
          checkpointCommits: await checkpointCommitsForCell(
            args.project_path,
            cell,
          ),
        });
        if (refusal) {
          blocked.push({
            task_id: parsedTaskId,
            path: wt,
            // cleanup_all has no discard flag: dirty always means "checkpoint".
            reason:
              refusal.error_code === "worktree_dirty"
                ? "checkpoint_required"
                : (refusal.error_code ?? "removal_refused"),
          });
        }
      }

      if (blocked.length > 0) {
        const result: WorktreeResult = {
          success: false,
          error_code: blocked[0].reason,
          error: `Refusing cleanup_all: ${blocked.length} worktree(s) not safe to remove (${blocked
            .map((entry) => entry.reason)
            .join(", ")}) - merge or checkpoint first`,
          blocked,
        };
        return JSON.stringify(result, null, 2);
      }

      let removedCount = 0;
      const failures: Array<{ path: string; error: string }> = [];
      for (const wt of worktrees) {
        const removeResult =
          await Bun.$`git -C ${args.project_path} worktree remove --force ${wt}`
            .quiet()
            .nothrow();
        if (removeResult.exitCode === 0) {
          removedCount++;
        } else {
          failures.push({
            path: wt,
            error: removeResult.stderr.toString().trim(),
          });
        }
      }

      if (failures.length > 0) {
        const result: WorktreeResult = {
          success: false,
          error_code: "worktree_removal_failed",
          error: `worktree_removal_failed: ${failures
            .map((failure) => failure.path)
            .join(", ")}`,
          removed_count: removedCount,
          failures,
        };
        return JSON.stringify(result, null, 2);
      }

      const result: WorktreeResult = {
        success: true,
        removed_count: removedCount,
      };
      return JSON.stringify(result, null, 2);
    }

    if (!args.task_id) {
      const result: WorktreeResult = {
        success: false,
        error: "Either task_id or cleanup_all must be provided",
      };
      return JSON.stringify(result, null, 2);
    }

    const worktreePath = getWorktreePath(args.project_path, args.task_id);

    // Check if worktree exists (use existsSync for directories)
    const exists = existsSync(worktreePath);
    if (!exists) {
      // Idempotent - already removed
      const result: WorktreeResult = {
        success: true,
        already_removed: true,
        removed_path: worktreePath,
      };
      return JSON.stringify(result, null, 2);
    }

    const head = await getCurrentCommit(worktreePath);
    const dirty = await hasUncommittedChanges(worktreePath);
    const checkpointCell = args.checkpoint_cell ?? args.task_id;
    const recordedMerge = await resolveRef(
      args.project_path,
      getMergedRef(args.task_id),
    );
    if (
      args.merged_commit !== undefined &&
      args.merged_commit !== recordedMerge
    ) {
      const result: WorktreeResult = {
        success: false,
        task_id: args.task_id,
        worktree_path: worktreePath,
        error_code: "merge_proof_unverified",
        error: `Refusing to remove ${worktreePath}: merged_commit ${shortCommit(args.merged_commit)} does not match any recorded merge ref - merge, run swarm_worktree_checkpoint, or pass discard:true`,
      };
      return JSON.stringify(result, null, 2);
    }
    const mergedCommit = recordedMerge;

    const refusal = await removalRefusal({
      projectPath: args.project_path,
      taskId: args.task_id,
      worktreePath,
      worktreeHead: head,
      dirty,
      mergedCommit,
      checkpointCommits: await checkpointCommitsForCell(
        args.project_path,
        checkpointCell,
      ),
      discard: args.discard,
    });
    if (refusal) {
      return JSON.stringify(refusal, null, 2);
    }

    // --force is only used when explicitly requested (or discard was accepted).
    const useForce = args.force === true || args.discard === true;
    const removeResult = useForce
      ? await Bun.$`git -C ${args.project_path} worktree remove --force ${worktreePath}`
          .quiet()
          .nothrow()
      : await Bun.$`git -C ${args.project_path} worktree remove ${worktreePath}`
          .quiet()
          .nothrow();

    if (removeResult.exitCode !== 0) {
      // No silent rm -rf fallback: report the failure with its path.
      const stderr = removeResult.stderr.toString().trim();
      const result: WorktreeResult = {
        success: false,
        task_id: args.task_id,
        worktree_path: worktreePath,
        error_code: "worktree_removal_failed",
        error: `worktree_removal_failed: ${worktreePath}${
          stderr ? `: ${stderr}` : ""
        }`,
      };
      return JSON.stringify(result, null, 2);
    }

    const result: WorktreeResult = {
      success: true,
      removed_path: worktreePath,
      task_id: args.task_id,
    };
    return JSON.stringify(result, null, 2);
  },
});

/**
 * List all worktrees for a project
 *
 * Returns info about active worktrees including task IDs and paths.
 */
export const swarm_worktree_list = tool({
  description: "List all active worktrees for a project",
  args: {
    project_path: z.string().describe("Absolute path to project root"),
  },
  async execute(args): Promise<string> {
    const listResult =
      await Bun.$`git -C ${args.project_path} worktree list --porcelain`
        .quiet()
        .nothrow();

    if (listResult.exitCode !== 0) {
      return JSON.stringify(
        {
          worktrees: [],
          count: 0,
          error: `Failed to list worktrees: ${listResult.stderr.toString()}`,
        },
        null,
        2,
      );
    }

    // Parse worktree list
    const output = listResult.stdout.toString();
    const worktreeDir = join(args.project_path, WORKTREE_DIR);

    const worktrees: WorktreeInfo[] = [];

    // Split by double newline (each worktree block)
    const blocks = output.split("\n\n").filter((b: string) => b.trim());

    for (const block of blocks) {
      const pathMatch = block.match(/^worktree (.+)$/m);
      const commitMatch = block.match(/^HEAD ([a-f0-9]+)$/m);
      const branchMatch = block.match(/^branch (.+)$/m);

      if (pathMatch && pathMatch[1].includes(worktreeDir)) {
        const path = pathMatch[1];
        const taskId = parseTaskIdFromPath(path);

        if (taskId) {
          worktrees.push({
            task_id: taskId,
            path,
            commit: commitMatch ? commitMatch[1] : "unknown",
            branch: branchMatch ? branchMatch[1] : undefined,
          });
        }
      }
    }

    return JSON.stringify(
      {
        worktrees,
        count: worktrees.length,
      },
      null,
      2,
    );
  },
});

// ============================================================================
// Isolation Mode Helpers
// ============================================================================

/**
 * Check if worktree isolation can be used
 *
 * Worktree mode requires:
 * - Clean working directory (no uncommitted changes)
 * - Valid git repository
 */
export async function canUseWorktreeIsolation(
  projectPath: string,
): Promise<{ canUse: boolean; reason?: string }> {
  if (!(await isGitRepo(projectPath))) {
    return { canUse: false, reason: "Not a git repository" };
  }

  if (await hasUncommittedChanges(projectPath)) {
    return {
      canUse: false,
      reason: "Uncommitted changes exist - commit or stash first",
    };
  }

  return { canUse: true };
}

/**
 * Get the current commit for worktree start point
 */
export async function getStartCommit(
  projectPath: string,
): Promise<string | null> {
  return getCurrentCommit(projectPath);
}

/**
 * Hard reset main branch to start commit (for abort)
 *
 * Destructive: requires confirm:true AND a prior checkpoint ref. Checkpoint
 * refs are retained for 30 days so the work remains recoverable.
 */
export async function resetToStartCommit(
  projectPath: string,
  startCommit: string,
  options: ResetToStartCommitOptions = {},
): Promise<{
  success: boolean;
  error?: string;
  error_code?: string;
  checkpoint_ref?: string;
}> {
  if (options.confirm !== true) {
    return {
      success: false,
      error_code: "confirm_required",
      error:
        "resetToStartCommit requires confirm:true - this discards commits after the start commit",
    };
  }

  const checkpointPrefix = options.checkpointCell
    ? `${CHECKPOINT_REF_PREFIX}/${sanitizeRefSegment(options.checkpointCell)}/`
    : CHECKPOINT_REF_PREFIX;
  const checkpoints = await listRefs(projectPath, checkpointPrefix);
  if (checkpoints.length === 0) {
    return {
      success: false,
      error_code: "checkpoint_required",
      error: `resetToStartCommit requires a prior checkpoint (${checkpointPrefix}) - run swarm_worktree_checkpoint first`,
    };
  }

  const result =
    await Bun.$`git -C ${projectPath} reset --hard ${startCommit}`
      .quiet()
      .nothrow();

  if (result.exitCode !== 0) {
    return {
      success: false,
      error: `Failed to reset: ${result.stderr.toString()}`,
    };
  }

  return { success: true, checkpoint_ref: checkpoints[0] };
}

// ============================================================================
// Exports
// ============================================================================

export const worktreeTools = {
  swarm_worktree_create,
  swarm_worktree_checkpoint,
  swarm_worktree_merge,
  swarm_worktree_cleanup,
  swarm_worktree_list,
};
