/**
 * `swarm_review` backend path: scope validation, evidence-defaulted file list,
 * backend call, new-file diff enrichment, warnings and native review recording.
 */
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
  // Resolve the actual git toplevel instead of trusting runtime.projectPath,
  // which may point at a subdirectory or a non-git path.
  let projectRoot: string | undefined;
  if (typeof runtime.projectPath === "string") {
    const toplevel = spawnSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: runtime.projectPath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    projectRoot = toplevel.status === 0 && typeof toplevel.stdout === "string"
      ? toplevel.stdout.trim()
      : runtime.projectPath;
  }
  const files = Array.isArray(reviewArgs.files_touched) ? (reviewArgs.files_touched as string[]) : [];
  // No git add here: workers may run in a sandbox where git write is blocked.
  // Untracked files are accepted in checkScopedReviewDiff when they exist on disk.
  let output: unknown;
  if (files.length === 0) {
    // No-file tasks (research, analysis) have no diff to review. Skip the
    // backend entirely and create a synthetic empty review so the plugin
    // can still record the native review and finalize the cell.
    output = {
      review_prompt: "## Files Modified\n\n## Code Changes\n```diff\n\n```\n\n## Review Criteria",
      context: { files_touched: [] },
    };
  } else {
    output = await runToolForSession(runtime, backendName, reviewArgs, sessionID, 120_000);
  }
  output = enrichReviewOutputWithNewFiles(output, files, runtime.projectPath ?? projectRoot);
  if (reviewWarnings.length > 0) {
    const record = parseBackendObject(output);
    output = typeof record.review_prompt === "string"
      ? { ...record, warnings: reviewWarnings }
      : { result: output, warnings: reviewWarnings };
  }
  if (recordReview) await recordNativeScopedReview(runtime, context, reviewArgs, output);
  return { output };
}
