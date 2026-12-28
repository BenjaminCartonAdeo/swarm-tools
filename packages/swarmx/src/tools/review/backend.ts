/**
 * `swarm_review` backend path: scope validation, evidence-defaulted file list,
 * backend call, new-file diff enrichment, warnings and native review recording.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { UnsupportedToolError } from "../../types";
import type {
  SwarmxRuntime,
  ToolExecuteContextLike,
  ToolExecuteResult,
  ToolSpec,
} from "../../types";
import { parseBackendObject } from "../errors";
import { runToolForSession } from "../runtime";
import { enrichReviewOutputWithNewFiles } from "./diff";
import {
  prepareReviewArgs,
  recordNativeScopedReview,
  validateReviewScope,
} from "./native";

export interface GitRunResult {
  readonly status: number | null;
  readonly stdout?: string | undefined;
}

export type GitRunner = (args: readonly string[], cwd: string) => GitRunResult;

const defaultGitRunner: GitRunner = (args, cwd) =>
  spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });

export function localDiff(file: string, projectRoot: string, runGit: GitRunner = defaultGitRunner): string {
  const target = resolve(projectRoot, file);
  if (!existsSync(target)) return "";
  const tracked = runGit(["diff", "HEAD", "--", file], projectRoot);
  if (tracked.status === 0 && typeof tracked.stdout === "string" && tracked.stdout.trim().length > 0) {
    return tracked.stdout.trim();
  }
  const untracked = runGit(["diff", "--no-index", "--", "/dev/null", file], projectRoot);
  return typeof untracked.stdout === "string" ? untracked.stdout.trim() : "";
}

/**
 * Native review prompt built in-process (no swarm CLI, no ${SWARMX_SWARM_BIN}).
 * Used when a WorkUnit runtime is wired and the legacy CLI review backend fails.
 */
export function nativeReviewOutput(
  files: readonly string[],
  projectRoot?: string,
  runGit: GitRunner = defaultGitRunner,
): Record<string, unknown> {
  const cwd = projectRoot ?? process.cwd();
  const diff = files.map((file) => localDiff(file, cwd, runGit)).filter((part) => part.length > 0).join("\n");
  return {
    review_prompt: [
      "## Files Modified",
      ...files.map((file) => `- \`${file}\``),
      "",
      "## Code Changes",
      "```diff",
      diff,
      "```",
      "",
      "## Review Criteria",
    ].join("\n"),
    context: { files_touched: [...files] },
  };
}

/**
 * Calls the legacy review backend and falls back to the in-process native
 * prompt when a WorkUnit runtime is wired. No-file tasks skip the backend.
 */
export async function backendReviewOutput(
  runtime: SwarmxRuntime,
  backendName: string,
  reviewArgs: Record<string, unknown>,
  sessionID: string,
  files: readonly string[],
  projectRoot: string | undefined,
  runGit: GitRunner = defaultGitRunner,
): Promise<unknown> {
  if (files.length === 0) {
    // No-file tasks (research, analysis) have no diff to review. Skip the
    // backend entirely and create a synthetic empty review so the plugin
    // can still record the native review and finalize the cell.
    return {
      review_prompt: "## Files Modified\n\n## Code Changes\n```diff\n\n```\n\n## Review Criteria",
      context: { files_touched: [] },
    };
  }
  try {
    return await runToolForSession(runtime, backendName, reviewArgs, sessionID, 120_000);
  } catch (error) {
    // swarmx: intentional-swallow native WorkUnit missions must not depend on the legacy
    // swarm CLI (${SWARMX_SWARM_BIN}); the CLI path stays as fallback for CLI-only runtimes.
    if (runtime.workUnit === undefined) throw error;
    return nativeReviewOutput(files, projectRoot, runGit);
  }
}

/**
 * Runs the `swarm_review` backend path: scope validation, evidence-defaulted
 * file list, backend call, new-file diff enrichment, warnings, and native
 * review recording.
 */
export async function runReviewBackend(
  spec: ToolSpec,
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
  sessionID: string,
): Promise<ToolExecuteResult> {
  const backendName = spec.backendName;
  if (backendName === undefined) {
    throw new UnsupportedToolError(spec.name, "backendName manquant dans le catalogue");
  }
  const explicitFiles = Object.prototype.hasOwnProperty.call(args, "files_touched");
  let reviewArgs = await validateReviewScope(runtime, args);
  let reviewWarnings: string[] = [];
  let recordReview = true;
  if (runtime.workUnit !== undefined) {
    const prepared = await prepareReviewArgs(runtime, context, reviewArgs, explicitFiles);
    reviewArgs = await validateReviewScope(runtime, prepared.args);
    reviewWarnings = prepared.warnings;
    recordReview = prepared.recordReview;
  }
  // Review scope is the git toplevel (repoRoot) of the session's workspace
  // identity: a worker in a linked worktree reviews its own checkout, never the
  // parent project directory.
  const identity = await runtime.resolveWorkspace?.(sessionID).catch(() => undefined); // swarmx: intentional-swallow identity failure falls back to the scoped root
  const projectRoot = identity?.repoRoot ?? runtime.projectPath;
  const files = Array.isArray(reviewArgs.files_touched) ? (reviewArgs.files_touched as string[]) : [];
  // No git add here: workers may run in a sandbox where git write is blocked.
  // Untracked files are accepted in checkScopedReviewDiff when they exist on disk.
  let output = await backendReviewOutput(
    runtime,
    backendName,
    reviewArgs,
    sessionID,
    files,
    projectRoot,
  );
  output = enrichReviewOutputWithNewFiles(output, files, projectRoot ?? identity?.repoRoot);
  if (reviewWarnings.length > 0) {
    const record = parseBackendObject(output);
    output = typeof record.review_prompt === "string"
      ? { ...record, warnings: reviewWarnings }
      : { result: output, warnings: reviewWarnings };
  }
  if (recordReview) await recordNativeScopedReview(runtime, context, reviewArgs, output);
  return { output };
}
