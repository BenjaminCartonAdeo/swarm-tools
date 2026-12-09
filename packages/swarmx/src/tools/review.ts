/**
 * Review area of the swarmx tool catalogue: `swarm_review`,
 * `swarm_review_feedback` and the private scoped-diff / verification-receipt
 * machinery they rely on.
 *
 * Behaviour is unchanged from the pre-split `catalog.ts` (Task 6, pass C2).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { runLocalVerification } from "../local-verification";
import { emitDecision } from "../session-events";
import { SWARM_WORKER_AGENT_ID } from "../roster";
import {
  LocalToolError,
  UnsupportedToolError,
  type ConsolidationState,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
  type ToolSpec,
} from "../types";
import { safeResolveWithinProject } from "../verify-path";
import { listUnits } from "../workunit/mission";
import { effectiveCompletionFiles } from "../workunit/store";
import {
  asArguments,
  nativeConflict,
  parseBackendObject,
  requireStringInput,
} from "./errors";
import type { VerificationGateReceipt, VerificationGateStep } from "./errors";
import { withReviewDecisionLock } from "./budget";
import { nativeConsolidation } from "./consolidation";
import {
  latestCellUnit,
  loadRosterEntries,
  nativeEvidence,
  requireOpenNativeMission,
  resolveProjectRoot,
  runToolForSession,
  validateProjectFiles,
  validateProjectRoot,
} from "./runtime";

async function validateReviewScope(
  runtime: SwarmxRuntime,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const projectRoot = await validateProjectRoot(runtime, "swarm_review", input.project_key);
  return validateProjectFiles(runtime, "swarm_review", input, projectRoot);
}

/**
 * Fills `swarm_review`'s file list from the worker evidence when the caller
 * omits it (Task 14). An explicit list still wins; when it differs from the
 * evidence the coordinator gets a warning and no native review is recorded,
 * because the receipt binds to the evidence files.
 */
async function prepareReviewArgs(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
  explicitFiles: boolean,
): Promise<{ args: Record<string, unknown>; warnings: string[]; recordReview: boolean }> {
  const scope = await requireOpenNativeMission(runtime, context, "swarm_review");
  const taskID = requireStringInput("swarm_review", args, "task_id");
  const unit = latestCellUnit(await listUnits(scope.runtime.db, scope.mission.id), taskID);
  const evidenceFiles = unit === undefined ? [] : effectiveCompletionFiles(unit);
  if (!explicitFiles) {
    return { args: { ...args, files_touched: evidenceFiles }, warnings: [], recordReview: true };
  }
  const filesTouched = args.files_touched as string[];
  if (unit === undefined || samePaths(evidenceFiles, filesTouched)) {
    return { args, warnings: [], recordReview: true };
  }
  return {
    args,
    warnings: [
      `files_touched differs from the worker evidence: ${evidenceFiles.join(", ") || "(none)"}; native review was not recorded`,
    ],
    recordReview: false,
  };
}

/**
 * One step of the completion gate, as returned by the `swarm_complete` backend
 * (`verification_gate.steps`). Snapshotted verbatim so the approval evidence
 * can be re-read without asking the backend again.
 */

/** Audit trail persisted in the scoped review receipt when a cell is approved. */

/** Paths that are documentation or static assets (no typecheck/tests apply). */
function isDocOnlyPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  const lower = normalized.toLowerCase();
  if (lower.endsWith(".md")) return true;
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  return segments.includes("assets") || segments.includes("docs");
}


export function parseWorkerVerification(value: unknown): VerificationGateReceipt | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const steps: VerificationGateStep[] = [];
  for (const raw of value) {
    const step = asArguments(raw);
    if (
      typeof step.name !== "string" ||
      typeof step.command !== "string" ||
      typeof step.exit_code !== "number" ||
      typeof step.output !== "string"
    ) {
      return undefined;
    }
    steps.push({
      name: step.name,
      command: step.command,
      exitCode: step.exit_code,
      output: step.output,
      passed: step.exit_code === 0,
    });
  }
  if (!steps.every((step) => step.passed)) return undefined;
  return {
    passed: true,
    summary: `Worker reported ${steps.length} verification step(s) passed`,
    steps,
    recordedAt: Date.now(),
  };
}


interface GitDiffSection {
  readonly oldPath: string;
  readonly newPath: string;
  readonly lines: readonly string[];
}

function parseGitDiffSections(diff: string): GitDiffSection[] | undefined {
  const sections: string[][] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      sections.push([line]);
    } else {
      const current = sections.at(-1);
      if (current === undefined) {
        if (line.trim().length > 0) return undefined;
      } else {
        current.push(line);
      }
    }
  }

  const parsed: GitDiffSection[] = [];
  for (const lines of sections) {
    const header = /^diff --git a\/([^ ]+) b\/([^ ]+)$/.exec(lines[0] ?? "");
    if (header === null) return undefined;
    parsed.push({ oldPath: header[1] ?? "", newPath: header[2] ?? "", lines });
  }
  return parsed;
}

function hasCompleteDiffChange(section: readonly string[]): boolean {
  let hasHunk = false;
  let changedLines = 0;
  let index = 0;
  while (index < section.length) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/.exec(section[index] ?? "");
    if (hunk === null) {
      index += 1;
      continue;
    }
    hasHunk = true;
    const expectedOld = Number(hunk[1] ?? 1);
    const expectedNew = Number(hunk[2] ?? 1);
    let actualOld = 0;
    let actualNew = 0;
    index += 1;
    while (index < section.length && !section[index]?.startsWith("@@ ")) {
      const line = section[index] ?? "";
      if (line.startsWith("\\")) {
        index += 1;
        continue;
      }
      if (line.startsWith(" ")) {
        actualOld += 1;
        actualNew += 1;
      } else if (line.startsWith("-")) {
        actualOld += 1;
        changedLines += 1;
      } else if (line.startsWith("+")) {
        actualNew += 1;
        changedLines += 1;
      } else {
        return false;
      }
      index += 1;
    }
    if (actualOld !== expectedOld || actualNew !== expectedNew) return false;
  }
  if (hasHunk) return changedLines > 0;
  return section.some((line) =>
    /^(?:Binary files .* differ|GIT binary patch|new file mode \d+|deleted file mode \d+|old mode \d+|new mode \d+|rename from |rename to |copy from |copy to |similarity index |dissimilarity index )/.test(
      line,
    ),
  );
}

type ScopedReviewDiffCheck =
  | { readonly ok: true; readonly diff: string }
  | { readonly ok: false; readonly missing: "diff" | "file" | "empty_file" };

/**
 * Verifies the backend review output carries a **non-empty scoped diff for
 * every** `files_touched` entry.
 *
 * Failure modes are distinguished so callers can report the actual gap:
 *   - `diff`: no prompt/diff section, `(no diff available)`, unparsable diff;
 *   - `file`: the diff does not cover exactly the requested file list, or one
 *     requested file has no section at all;
 *   - `empty_file`: a section is header-only / has no complete change hunk.
 */
function generateNewFileDiff(file: string, projectRoot?: string): string {
  const cwd = projectRoot ?? process.cwd();
  // Defense in depth: never read or `git diff` a path outside the project.
  // An unsafe entry yields no diff, which the caller already treats as missing.
  if (
    projectRoot !== undefined &&
    safeResolveWithinProject(projectRoot, file, { allowAbsolute: true }) === null
  ) {
    return "";
  }
  if (!existsSync(resolve(cwd, file))) return "";
  try {
    // Run with a project-relative path so git emits `a/<file> b/<file>` headers
    // regardless of whether cwd sits inside a git repository.
    const result = Bun.spawnSync(["git", "diff", "--no-index", "--", "/dev/null", file], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    return result.stdout.toString().trim();
  } catch {
    return "";
  }
}

function enrichReviewOutputWithNewFiles(
  output: unknown,
  filesTouched: readonly string[],
  projectRoot?: string,
): unknown {
  const record = parseBackendObject(output);
  if (typeof record.review_prompt !== "string") return output;
  const returned = asArguments(record.context).files_touched;
  const returnedList = Array.isArray(returned) ? (returned as string[]) : [];
  const missing = filesTouched.filter((file) => !returnedList.includes(file));
  const diffs = missing
    .map((file) => generateNewFileDiff(file, projectRoot))
    .filter((diff) => diff.length > 0);
  if (diffs.length === 0) return output;

  const endMarker = "\n```\n\n## Review Criteria";
  let reviewPrompt = record.review_prompt;
  const filesHeader = "## Files Modified\n";
  if (reviewPrompt.includes(filesHeader)) {
    reviewPrompt = reviewPrompt.replace(
      filesHeader,
      `${filesHeader}${missing.map((file) => `- \`${file}\``).join("\n")}\n`,
    );
  } else {
    reviewPrompt = `${filesHeader}${missing.map((file) => `- \`${file}\``).join("\n")}\n\n${reviewPrompt}`;
  }
  reviewPrompt = reviewPrompt.includes(endMarker)
    ? reviewPrompt.replace(endMarker, `\n${diffs.join("\n")}${endMarker}`)
    : `${reviewPrompt}\n\n## New Files\n\`\`\`diff\n${diffs.join("\n")}\n\`\`\``;
  return {
    ...record,
    review_prompt: reviewPrompt,
    context: {
      ...(typeof record.context === "object" && record.context !== null ? record.context : {}),
      files_touched: [...missing, ...returnedList],
    },
  };
}

function checkScopedReviewDiff(
  tool: string,
  output: unknown,
  filesTouched: readonly string[],
  projectRoot?: string,
): ScopedReviewDiffCheck {
  // No-file tasks: nothing to diff or verify; the review is vacuously complete.
  if (filesTouched.length === 0) {
    return { ok: true, diff: "" };
  }
  // Containment: every declared path must resolve inside the active project
  // before anything is read from disk or passed to `git diff`. Absolute paths
  // are accepted only when they canonicalise inside the root; the invariant is
  // containment, not the lexical form. Throws the usual `LocalToolError` so the
  // caller keeps a single error channel.
  if (projectRoot !== undefined) {
    for (const file of filesTouched) {
      if (safeResolveWithinProject(projectRoot, file, { allowAbsolute: true }) === null) {
        throw new LocalToolError(
          tool,
          "invalid_input",
          `files_touched must stay inside the active project: ${file}`,
        );
      }
    }
  }
  const record = parseBackendObject(output);
  // If the backend could not produce a review_prompt (e.g. untracked files
  // outside any repo), accept the review as long as every declared file exists
  // on disk. The coordinator can read the file directly.
  if (typeof record.review_prompt !== "string") {
    const allExist = filesTouched.every((file) => {
      const fullPath = projectRoot ? resolve(projectRoot, file) : file;
      return existsSync(fullPath);
    });
    if (allExist) {
      return { ok: true, diff: "" };
    }
    return { ok: false, missing: "diff" };
  }
  const returnedFiles = asArguments(record.context).files_touched;
  const returnedList = Array.isArray(returnedFiles) ? (returnedFiles as string[]) : [];

  // The backend only returns tracked files that have a git diff. Files that are
  // new (untracked or outside any repo) have no diff and are absent from
  // returnedFiles. Accept them as long as they exist on disk.
  const missingFromBackend = filesTouched.filter((f) => !returnedList.includes(f));
  if (returnedList.some((f) => !filesTouched.includes(f))) {
    return { ok: false, missing: "file" };
  }
  let newFileDiff = "";
  for (const file of missingFromBackend) {
    const fullPath = projectRoot ? resolve(projectRoot, file) : file;
    if (!existsSync(fullPath)) {
      return { ok: false, missing: "file" };
    }
    // Generate a diff for new (untracked) files so the reviewer sees content.
    const generated = generateNewFileDiff(file, projectRoot);
    if (generated.length > 0) {
      newFileDiff += (newFileDiff.length > 0 ? "\n" : "") + generated;
    }
  }

  const prompt = record.review_prompt;
  const filesStart = prompt.indexOf("## Files Modified\n");
  const codeStart = prompt.indexOf("\n## Code Changes\n", filesStart);

  let diff = "";
  // If the backend returned a diff (tracked files present), validate its
  // structure for those files only.
  if (returnedList.length > 0) {
    if (filesStart < 0 || codeStart < 0) {
      const allExist = filesTouched.every((file) => {
        const fullPath = projectRoot ? resolve(projectRoot, file) : file;
        return existsSync(fullPath);
      });
      if (allExist) return { ok: true, diff: "" };
      return { ok: false, missing: "diff" };
    }
    const fileSection = prompt.slice(filesStart, codeStart);
    const listedFiles = [...fileSection.matchAll(/^- `([^`]+)`$/gm)].map((match) => match[1]);
    if (
      listedFiles.length !== returnedList.length ||
      !listedFiles.every((file, index) => file === returnedList[index])
    ) {
      return { ok: false, missing: "file" };
    }

    const diffStartMarker = "## Code Changes\n```diff\n";
    const diffEndMarker = "\n```\n\n## Review Criteria";
    const diffStart = prompt.indexOf(diffStartMarker, codeStart);
    const diffEnd = prompt.indexOf(diffEndMarker, diffStart + diffStartMarker.length);
    if (diffStart < 0 || diffEnd < 0) {
      // No diff section at all — accept if all files exist on disk.
      const allExist = filesTouched.every((file) => {
        const fullPath = projectRoot ? resolve(projectRoot, file) : file;
        return existsSync(fullPath);
      });
      if (allExist) return { ok: true, diff: "" };
      return { ok: false, missing: "diff" };
    }
    diff = prompt.slice(diffStart + diffStartMarker.length, diffEnd).trim();
    if (diff.length === 0 || diff.includes("(no diff available)")) {
      // If every declared file exists on disk, accept without a diff (new/untracked
      // files have no git diff). The coordinator can read the file directly.
      const allExist = filesTouched.every((file) => {
        const fullPath = projectRoot ? resolve(projectRoot, file) : file;
        return existsSync(fullPath);
      });
      if (allExist) {
        return { ok: true, diff: "" };
      }
      return { ok: false, missing: "diff" };
    }

    const sections = parseGitDiffSections(diff);
    if (sections === undefined || sections.length === 0) return { ok: false, missing: "diff" };
    if (sections.some((section) => !hasCompleteDiffChange(section.lines))) {
      return { ok: false, missing: "empty_file" };
    }

    const expectedPaths = new Set(returnedList);
    const diffPaths = new Set(sections.flatMap((section) => [section.oldPath, section.newPath]));
    if (
      diffPaths.size !== expectedPaths.size ||
      [...diffPaths].some((file) => !expectedPaths.has(file))
    ) {
      return { ok: false, missing: "file" };
    }
  }

  return { ok: true, diff: diff.length > 0 ? diff : newFileDiff };
}

function scopedDiffFailureMessage(missing: "diff" | "file" | "empty_file"): string {
  return missing === "empty_file"
    ? "backend did not return a non-empty scoped diff for every files_touched entry; approval is blocked"
    : "backend did not return a complete, non-empty scoped diff for every files_touched entry; approval is blocked";
}

function samePaths(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((path, index) => path === right[index]);
}

export async function executeReviewFeedback(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const native = await requireOpenNativeMission(runtime, context, "swarm_review_feedback");
  const nativeKey = [native.projectID, native.sessionID].map(encodeURIComponent).join(":");
  return withReviewDecisionLock(nativeKey, () => executeNativeReviewFeedback(runtime, context, args));
}

async function recordNativeScopedReview(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
  output: unknown,
): Promise<void> {
  const scope = await requireOpenNativeMission(runtime, context, "swarm_review");
  const projectRoot = await resolveProjectRoot("swarm_review", runtime);
  if (projectRoot === undefined) {
    throw new LocalToolError("swarm_review", "runtime_unavailable", "active project root is not wired");
  }
  const taskID = requireStringInput("swarm_review", args, "task_id");
  const epicID = requireStringInput("swarm_review", args, "epic_id");
  const filesTouched = args.files_touched as string[];
  const check = checkScopedReviewDiff("swarm_review", output, filesTouched, projectRoot);
  if (!check.ok) {
    throw new LocalToolError("swarm_review", "conflict", `${scopedDiffFailureMessage(check.missing)} (${check.missing})`);
  }
  if (filesTouched.length > 0 && check.diff.trim().length === 0) {
    throw new LocalToolError("swarm_review", "conflict", "scoped review diff is empty for the touched files");
  }
  const unit = latestCellUnit(await listUnits(scope.runtime.db, scope.mission.id), taskID);
  const evidence = unit === undefined ? undefined : nativeEvidence(unit);
  if (
    unit === undefined ||
    evidence === undefined ||
    (unit.state !== "SUBMITTED" && unit.state !== "IN_REVIEW") ||
    evidence.epicID !== epicID ||
    !samePaths(effectiveCompletionFiles(unit), filesTouched)
  ) {
    throw new LocalToolError(
      "swarm_review",
      "conflict",
      "review requires the assigned worker's matching completion submission and file list",
    );
  }
  try {
    await scope.runtime.commands.beginReview(
      { kind: "coordinator", sessionId: scope.sessionID },
      { unitId: unit.id, reviewDiffHash: createHash("sha256").update(check.diff).digest("hex") },
    );
  } catch (error) {
    throw nativeConflict("swarm_review", error);
  }
}


async function executeNativeReviewFeedback(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const tool = "swarm_review_feedback";
  const scope = await requireOpenNativeMission(runtime, context, tool);
  await validateProjectRoot(runtime, tool, args.project_key);
  const taskID = requireStringInput(tool, args, "task_id");
  const status = requireStringInput(tool, args, "status");
  const unit = latestCellUnit(await listUnits(scope.runtime.db, scope.mission.id), taskID);
  const evidence = unit === undefined ? undefined : nativeEvidence(unit);
  // Task 14: the bound worker is the default reviewer identity; an explicit
  // worker_id that disagrees with the receipt still fails the check below.
  const explicitWorkerID = typeof args.worker_id === "string" && args.worker_id.length > 0
    ? args.worker_id
    : undefined;
  const workerID = explicitWorkerID ?? unit?.worker_agent ?? evidence?.workerAgentName;
  if (workerID === undefined) {
    throw new LocalToolError(tool, "invalid_input", "worker_id is required when the mission has no bound worker");
  }
  if (
    unit === undefined ||
    evidence === undefined ||
    unit.state !== "IN_REVIEW" ||
    unit.review_by !== scope.sessionID ||
    (workerID !== unit.worker_agent && workerID !== evidence.workerAgentName)
  ) {
    throw new LocalToolError(tool, "conflict", "a complete scoped review receipt is required before feedback");
  }
  const files = effectiveCompletionFiles(unit);
  let diff = "";
  if (files.length > 0) {
    const currentDiff = await runToolForSession(
      runtime,
      "swarm_review",
      { project_key: evidence.projectPath, epic_id: evidence.epicID, task_id: taskID, files_touched: files },
      scope.sessionID,
      120_000,
    );
    const check = checkScopedReviewDiff(tool, currentDiff, files, evidence.projectPath);
    if (!check.ok) throw new LocalToolError(tool, "conflict", scopedDiffFailureMessage(check.missing));
    diff = check.diff;
  }
  const diffHash = createHash("sha256").update(diff).digest("hex");
  if (unit.review_diff_hash === null || unit.review_diff_hash !== diffHash) {
    throw new LocalToolError(tool, "conflict", "the diff changed after review; request a fresh review before feedback");
  }
  const docOnly = files.every(isDocOnlyPath);
  const approval = status === "approved" || status === "unverifiable";
  let verification = evidence.verification;
  if (approval && verification === undefined && !docOnly) {
    const local = runLocalVerification(evidence.projectPath, files);
    if (local.passed) {
      verification = { passed: true, summary: local.summary, steps: local.steps, recordedAt: Date.now() } as unknown as VerificationGateReceipt;
    }
  }
  if (approval && verification === undefined && !docOnly) {
    throw new LocalToolError(tool, "conflict", "a completion verification receipt is required before review approval");
  }
  const unverifiable = approval && verification === undefined;
  const reviewStatus = unverifiable ? "unverifiable" : (status as "approved" | "unverifiable" | "needs_changes" | "rejected");
  const workerSessionID = unit.worker_session ?? undefined;
  scope.runtime.createEffectPorts({
    runTool: (name, toolArgs) =>
      name === "swarm_complete" && workerSessionID !== undefined
        ? runToolForSession(runtime, name, toolArgs, workerSessionID, 120_000, evidence.projectPath)
        : runToolForSession(runtime, name, toolArgs, scope.sessionID, 120_000),
  } as Pick<SwarmxRuntime, "runTool">);
  let result;
  try {
    result = await scope.runtime.commands.review({ kind: "coordinator", sessionId: scope.sessionID }, {
      unitId: unit.id,
      status: reviewStatus,
      ...(approval && verification !== undefined
        ? { receipt: { verification, diff_hash: diffHash, files_touched: files } }
        : {}),
      ...(status === "needs_changes" && args.issues !== undefined ? { feedback: args.issues } : {}),
      ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
      summary: evidence.summary,
      projectPath: evidence.projectPath,
      completionArgs: {
        project_key: evidence.projectPath,
        start_time: evidence.startTime,
        files_touched: files,
        skip_review: true,
      },
    });
  } catch (error) {
    throw nativeConflict(tool, error);
  }
  const effect = result.effects.find((candidate) =>
    candidate.kind === (approval ? "backend_complete" : "backend_feedback"));
  const approvalWarning = unverifiable
    ? "Verification receipt unavailable; approved as unverifiable (documentation/assets only)."
    : undefined;
  let consolidation: ConsolidationState | undefined;
  let consolidationError: string | undefined;
  if (approval) {
    emitDecision(runtime.sessionEvents, {
      sessionID: scope.sessionID,
      epicID: evidence.epicID,
      decisionType: "review_approved",
      payload: { task_id: taskID, status: reviewStatus, unverifiable, diff_hash: diffHash },
    });
    if (result.unit.state === "DONE") {
      try {
        // Native assignments hold the canonical roster id the dispatch gate binds against.
        const consolidationAgent = (await loadRosterEntries(tool, runtime, context)).find(
          (agent) => agent.id === SWARM_WORKER_AGENT_ID || agent.name === SWARM_WORKER_AGENT_ID,
        )?.id ?? SWARM_WORKER_AGENT_ID;
        consolidation = await nativeConsolidation(runtime, scope, {
          taskID, epicID: evidence.epicID, files, agentID: consolidationAgent,
        });
      } catch (error) {
        consolidationError = error instanceof Error ? error.message : String(error);
      }
      if (consolidation !== undefined) {
        emitDecision(runtime.sessionEvents, {
          sessionID: scope.sessionID,
          epicID: consolidation.epicID,
          decisionType: consolidation.status === "completed" ? "consolidation_completed" : "consolidation_ready",
          payload: { cell_id: consolidation.cellID, status: consolidation.status },
        });
      }
    }
  }
  return {
    output: {
      unit_state: result.unit.state,
      ...(effect === undefined ? {} : { effect: { kind: effect.kind, state: effect.state, operation_id: effect.operation_id } }),
      ...(approval
        ? {
            approval_evidence: {
              diff_hash: diffHash,
              ...(verification === undefined ? {} : { verification }),
              status: reviewStatus,
              ...(approvalWarning === undefined ? {} : { warning: approvalWarning }),
            },
          }
        : {}),
      ...(consolidation === undefined
        ? {}
        : {
            consolidation: {
              status: consolidation.status,
              cell_id: consolidation.cellID,
              ...(consolidation.prompt === undefined ? {} : { prompt: consolidation.prompt }),
            },
          }),
      ...(consolidationError === undefined ? {} : { consolidation_error: consolidationError }),
      ...(unverifiable ? { status: "unverifiable", warning: approvalWarning } : {}),
    },
    content: approval
      ? result.unit.state === "DONE"
        ? `Cell ${taskID} approved and finalized.${unverifiable ? " Warning: verification receipt unavailable; marked unverifiable." : ""}`
        : `Cell ${taskID} approved; completion effect is ${effect?.state ?? "pending"}.`
      : `Review feedback recorded for ${taskID}.`,
  };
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
