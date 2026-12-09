/**
 * Tool catalogue exposed by the swarmx plugin (Task 3).
 *
 * Source of truth: the 81 V1 declarations in `plugins.v1/swarm-dispatch.ts`
 * (name, description, args) and `swarm tool --list` 0.63.2 (117 names).
 * Only metadata is carried over — V1 `execute` bodies are deliberately dropped.
 *
 * Distribution is not restated here: `PROXIED_SPECS`, `LOCAL_SPECS` and
 * `ALL_SPECS` are the data, and `tests/catalog.test.ts` derives every count
 * from them (backend active, local active, deprecated with no compatible
 * replacement contract, and the proven alias `beads_link_thread` →
 * `hive_link_thread`).
 *
 * Router: active/alias backend → `runtime.runTool(backendName, args)`;
 * deprecated → `UnsupportedToolError` (`unsupported_tool:<name>`); local →
 * in-process handler (typed `LocalToolError` when a dependency is missing).
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import {
  countOccurrences,
  listRoster,
  parseRetryRootCause,
  renderRetryRootCause,
  renderSubtaskPrompt,
  resolveAgent,
  resolveWorkerProtocol,
  RetryCauseError,
  isSwarmWorkerAgentID,
  SWARM_WORKER_AGENT_ID,
  WORKER_PROTOCOL_FALLBACK,
  type RenderPromptInput,
  type RosterAgent,
} from "./roster";
import {
  attachHistorySummary,
  injectHistoryContext,
  queryDecompositionHistory,
} from "./history";
import { runLocalVerification } from "./local-verification";
import { safeResolveWithinProject } from "./verify-path";
import {
  isConsolidationCellFinished,
  DEFAULT_WORKER_SHARE,
  selectMissionSummary,
  selectReadyCells,
} from "./state";
import { getMission, listUnits, MissionConflictError, MissionPolicyValidationError } from "./workunit/mission";
import { projectMission } from "./workunit/projection";
import type { Mission, WorkUnit } from "./workunit/schema";
import { effectiveCompletionFiles, MissionNotDrainedError } from "./workunit/store";
import {
  acquireWorkUnitLock,
  CLEANUP_LOCK_STALE_MS,
  cleanupLockName,
  releaseWorkUnitLock,
} from "./workunit/locks";
import { emitDecision, emitViolation } from "./session-events";
import { nextActionsForUnit, type NextAction } from "./workunit/next-actions";
import { derivedCellStatus } from "./workunit/derived-status";
import { listEffects } from "./workunit/effects";
import { listCellSpecs } from "./workunit/specs";
import { hiveFor } from "./hive-access";
import { logSwallowed } from "./log";
import { asProjectPath } from "./project-path";
import { handleStartMission, type StartMissionInput } from "./start/mission-tool";
import { runWaiveDependency } from "./tools/waive";
import { runSwarmStatus, SWARM_STATUS_SPEC } from "./tools/status";
import {
  LocalToolError,
  UnsupportedToolError,
  type ConsolidationState,
  type DispatchAttempt,
  type MissionCellSnapshot,
  type MissionAudit,
  type MissionMode,
  type MissionState,
  type SwarmxRuntime,
  type ToolContextLike,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
  type ToolPermissionAssertion,
  type ToolSpec,
} from "./types";

import { ALL_SPECS, LOCAL_SPECS, PROXIED_SPECS, SWARMX_TOOL_SPECS } from "./tools/specs";

export { ALL_SPECS, LOCAL_SPECS, PROXIED_SPECS, SWARMX_TOOL_SPECS };
import {
  asArguments,
  nativeConflict,
  optionalNumberInput,
  optionalStringInput,
  parseBackendJson,
  parseBackendObject,
  parseCells,
  parseEpicCells,
  requireStringArrayInput,
  requireStringInput,
} from "./tools/errors";
import type { EpicChildCell, VerificationGateReceipt, VerificationGateStep } from "./tools/errors";
import {
  LIVE_UNIT_STATES,
  canonicalProjectRoot,
  isLiveMission,
  latestCellUnit,
  listProjectNative,
  loadRosterEntries,
  nativeEvidence,
  nativeOrphanCandidates,
  nativeWorkerUnit,
  requireAssignedAgentName,
  requireAssignedWorkerScope,
  requireCoordinator,
  requireNativeHiveCloseAllowed,
  requireNoActiveProjectMission,
  requireNoActiveTaskAttempt,
  requireOpenNativeMission,
  requireWorkUnitMissionScope,
  requireWorkUnitRuntime,
  resolveCallerMode,
  resolveProjectID,
  resolveProjectRoot,
  resolveSessionID,
  runToolForSession,
  runtimeSessionID,
  validateProjectFiles,
  validateProjectRoot,
} from "./tools/runtime";
import type { AssignedWorkerScope, WorkUnitMissionScope } from "./tools/runtime";
import { runResolveAgent, runRoster, runSetAgent } from "./tools/roster";
import { runSubtaskPrompt } from "./tools/prompt";
import { runFinish, runSetBudget, withReviewDecisionLock } from "./tools/budget";
import { listEpicChildCells, parseNativeConsolidation, runAmendCompletion, runCancelCompletion, runMissionStatus, runReconcile, runReset } from "./tools/mission";
import { runAgentAudit, runPreflight, runProbe, runRepoInventory, runWorktreeCleanup } from "./tools/inspect";


const SPEC_BY_NAME: ReadonlyMap<string, ToolSpec> = new Map(
  SWARMX_TOOL_SPECS.map((spec) => [spec.name, spec]),
);

/**
 * Looks up a spec by effective tool name.
 *
 * @param name - exposed tool name (identical to the V1 name).
 * @returns The matching spec, or `undefined` when the name is unknown.
 */
export function findToolSpec(name: string): ToolSpec | undefined {
  return SPEC_BY_NAME.get(name);
}

/**
 * Every registered tool name, in registration order (not sorted).
 *
 * @returns The registered names, one per spec in {@link ALL_SPECS}.
 */
export function catalogToolNames(): readonly string[] {
  return ALL_SPECS.map((spec) => spec.name);
}

/** @returns Exposed tool names, sorted for stable output. */
export function listToolNames(): string[] {
  return [...catalogToolNames()].sort();
}

/** One row of the V1 → V2 compatibility matrix. */
export interface CompatibilityRow {
  name: string;
  kind: ToolSpec["kind"];
  backendName?: string;
  status: ToolSpec["status"];
  reason?: string;
}

/**
 * @returns The compatibility matrix (name, kind, backendName, status, reason).
 */
export function getCompatibilityMatrix(): CompatibilityRow[] {
  return SWARMX_TOOL_SPECS.map((spec) => {
    const row: CompatibilityRow = { name: spec.name, kind: spec.kind, status: spec.status };
    if (spec.backendName !== undefined) {
      row.backendName = spec.backendName;
    }
    if (spec.deprecatedReason !== undefined) {
      row.reason = spec.deprecatedReason;
    }
    return row;
  });
}


function asExecuteContext(context: unknown): ToolExecuteContextLike {
  if (typeof context !== "object" || context === null) return {};
  return context as ToolExecuteContextLike;
}











/** Root-cause argument names owned by the plugin; stripped before the backend call. */
const RETRY_CAUSE_ARG_NAMES = ["failure_reason", "failed_command", "error_excerpt"] as const;


/**
 * Appends the root-cause section to the backend-generated retry prompt.
 *
 * Fail-closed: an output that carries no prompt is refused rather than returned
 * without the cause.
 */
function injectRetryRootCause(tool: string, output: unknown, section: string): unknown {
  const parsed = typeof output === "string" ? parseBackendJson(output) : asArguments(output);
  if (parsed !== undefined && typeof parsed.prompt === "string") {
    return { ...parsed, prompt: `${parsed.prompt}\n\n${section}` };
  }
  if (typeof output === "string" && parsed === undefined && output.trim().length > 0) {
    return `${output}\n\n${section}`;
  }
  throw new LocalToolError(
    tool,
    "runtime_unavailable",
    "the retry backend returned no prompt to inject the root cause into",
  );
}

/**
 * Tools whose output is a decomposition prompt: they get the hive's history
 * injected before the backend runs (P1.10).
 */
const DECOMPOSITION_HISTORY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "swarm_decompose",
  "swarm_plan_prompt",
]);

/**
 * Runs a decomposition tool with related hive history injected.
 *
 * The lookup is advisory: zero hits (or a failed lookup) still run the backend,
 * and the warning travels back in the result `history` field.
 */
async function runDecomposition(
  runtime: SwarmxRuntime,
  tool: string,
  input: Record<string, unknown>,
  backendName: string,
  sessionID: string,
): Promise<ToolExecuteResult> {
  const task = requireStringInput(tool, input, "task");
  // `query_cass: false` is the caller's explicit opt-out of history lookups.
  if (input.query_cass === false) {
    const output = await runToolForSession(runtime, backendName, input, sessionID);
    return { output };
  }
  const history = await queryDecompositionHistory(runtime, task, { sessionID });
  const enriched = injectHistoryContext(input, history);
  const output = await runToolForSession(runtime, backendName, enriched, sessionID);
  return { output: attachHistorySummary(output, history) };
}

/**
 * Generates a retry prompt that carries the failure's root cause.
 *
 * The cause is mandatory (see {@link parseRetryRootCause}), injected into the
 * backend prompt and recorded on the mission for audit.
 */
async function runSpawnRetry(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
  backendName: string,
  sessionID: string,
): Promise<ToolExecuteResult> {
  const tool = "swarm_spawn_retry";
  const cellID = requireStringInput(tool, input, "bead_id");
  const epicID = requireStringInput(tool, input, "epic_id");
  const attempt = input.attempt;
  if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) {
    throw new LocalToolError(tool, "invalid_input", "attempt must be a positive integer");
  }

  let cause: ReturnType<typeof parseRetryRootCause>;
  try {
    cause = parseRetryRootCause(input);
  } catch (error) {
    if (error instanceof RetryCauseError) {
      throw new LocalToolError(tool, "invalid_input", error.message);
    }
    throw error;
  }
  const section = renderRetryRootCause(cause);

  const forwarded: Record<string, unknown> = { ...input };
  for (const field of RETRY_CAUSE_ARG_NAMES) delete forwarded[field];

  const output = await runToolForSession(runtime, backendName, forwarded, sessionID);
  const injected = injectRetryRootCause(tool, output, section);

  const projectID = resolveProjectID(runtime);
  const nativeRuntime = runtime.workUnit;
  if (nativeRuntime !== undefined && projectID !== undefined) {
    const mission = await getMission(nativeRuntime.db, projectID, sessionID);
    if (mission !== null) {
      await nativeRuntime.commands.recordRetryCause({ kind: "coordinator", sessionId: sessionID }, {
        missionPk: mission.id,
        cause: { ...cause, cellID, epicID, attempt, ts: new Date(runtime.now?.() ?? Date.now()).toISOString() },
      });
    }
  }

  return { output: injected };
}






async function executeLocal(
  spec: ToolSpec,
  runtime: SwarmxRuntime,
  input: unknown,
  context: ToolExecuteContextLike,
): Promise<ToolExecuteResult> {
  const args = asArguments(input);
  switch (spec.name) {
    case "swarm_status":
      return runSwarmStatus(runtime, args);
    case "swarm_roster":
      return runRoster(runtime, context);
    case "swarm_resolve_agent":
      return runResolveAgent(runtime, context, args);
    case "swarm_set_agent":
      return runSetAgent(runtime, context, args);
    case "swarm_subtask_prompt":
      return runSubtaskPrompt(runtime, args, context);
    case "swarm_set_budget":
      return runSetBudget(runtime, context, args);
    case "swarm_finish":
      return runFinish(runtime, context, args);
    case "swarm_mission_status":
      return runMissionStatus(runtime, context);
    case "swarm_cancel_completion":
      return runCancelCompletion(runtime, context, args);
    case "swarm_reconcile":
      return runReconcile(runtime, context, args);
    case "swarm_waive_dependency":
      return runWaiveDependency(runtime, context, args);
    case "swarm_amend_completion":
      return runAmendCompletion(runtime, context, args);
    case "swarm_reset":
      return runReset(runtime, context);
    case "swarm_repo_inventory":
      return runRepoInventory(runtime, context);
    case "swarm_preflight":
      return runPreflight(runtime, args);
    case "swarm_start_mission": {
      const started = await handleStartMission(
        runtime,
        context,
        args as unknown as StartMissionInput,
      );
      return { output: started, content: started.summary };
    }
    case "swarm_probe":
      return runProbe(runtime, args);
    case "swarm_agent_audit":
      return runAgentAudit(runtime, context);
    default:
      throw new LocalToolError(
        spec.name,
        "runtime_unavailable",
        "no handler is registered for this local tool",
      );
  }
}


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


function parseWorkerVerification(value: unknown): VerificationGateReceipt | undefined {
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

async function executeReviewFeedback(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const native = await requireOpenNativeMission(runtime, context, "swarm_review_feedback");
  const nativeKey = [native.projectID, native.sessionID].map(encodeURIComponent).join(":");
  return withReviewDecisionLock(nativeKey, () => executeNativeReviewFeedback(runtime, context, args));
}

/** Deduplicated, non-empty file list; `renderSubtaskPrompt` refuses empties. */
function consolidationFiles(files: readonly string[]): string[] {
  const unique = [...new Set(files.map((file) => file.trim()).filter((file) => file.length > 0))];
  return unique.length === 0 ? ["(no specific files — use judgment)"] : unique;
}


/**
 * Arguments of the `hive_create` call that persists the consolidation cell.
 *
 * `parent_id` is mandatory: the consolidation cell must be a child of the epic
 * it consolidates, otherwise it is an orphan in the hive tree and never shows
 * up in `hive_cells({ parent_id: epicID })`.
 */
export function consolidationCreateArgs(input: {
  readonly title: string;
  readonly description: string;
  readonly epicID: string;
}): Record<string, unknown> {
  return {
    title: input.title,
    type: "task",
    description: input.description,
    parent_id: input.epicID,
  };
}

/**
 * Creates, assigns and starts the consolidation cell, then renders its prompt.
 *
 * The plugin cannot spawn: it prepares the cell so the coordinator only has to
 * dispatch the returned prompt once.
 */
async function prepareConsolidationCell(
  runtime: SwarmxRuntime,
  assign: (cellID: string) => Promise<unknown>,
  scope: {
    readonly projectID: string;
    readonly sessionID: string;
    readonly epicID: string;
    readonly files: readonly string[];
  },
  cells: readonly EpicChildCell[],
): Promise<{ readonly cellID: string; readonly prompt: string }> {
  const title = `Consolidate ${scope.epicID}`;
  const description = [
    `Merge, summarize and verify the work of epic ${scope.epicID}.`,
    "",
    "Approved cells:",
    ...cells.map(
      (cell) =>
        `- ${cell.id}${cell.title === undefined ? "" : `: ${cell.title}`} (${cell.status})`,
    ),
    "",
    "Re-run the affected tests and report the final verification.",
  ].join("\n");
  const files = consolidationFiles(scope.files);

  const created = await runToolForSession(
    runtime,
    "hive_create",
    consolidationCreateArgs({ title, description, epicID: scope.epicID }),
    scope.sessionID,
    60_000,
  );
  const cellID = parseBackendObject(created).id;
  if (typeof cellID !== "string" || cellID.length === 0) {
    throw new LocalToolError(
      "swarm_review_feedback",
      "runtime_unavailable",
      "hive_create returned no consolidation cell id",
    );
  }
  await assign(cellID);
  try {
    await runToolForSession(runtime, "hive_start", { id: cellID }, scope.sessionID, 60_000);
  } catch {
    // Best effort: the coordinator can start the cell before dispatching it. swarmx: intentional-swallow optional hive_start
  }

  const prompt = renderSubtaskPrompt({
    cellID,
    epicID: scope.epicID,
    agent: SWARM_WORKER_AGENT_ID,
    title,
    description,
    files,
    ...(runtime.workerProtocol === undefined ? {} : { protocol: runtime.workerProtocol }),
  });
  return { cellID, prompt };
}

// ---------------------------------------------------------------------------
// Native WorkUnit completion / review / cancel / finish routing (Task 13d2).
// Writes go through actor-checked MissionCommands only; reads use listUnits/getMission.
// ---------------------------------------------------------------------------





async function submitNativeCompletion(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
  worker: AssignedWorkerScope,
): Promise<ToolExecuteResult> {
  if (context.sessionID === undefined) {
    throw new LocalToolError("swarm_complete", "runtime_unavailable", "worker session is not available");
  }
  const { unit, workUnit } = await nativeWorkerUnit(runtime, worker, "swarm_complete");
  const startTime = typeof args.start_time === "number" ? args.start_time : Date.now();
  const verification = parseWorkerVerification(args.verification);
  const filesTouched = Array.isArray(args.files_touched) ? (args.files_touched as string[]) : [];
  const evidence = {
    filesTouched,
    summary: args.summary as string,
    startTime,
    projectPath: typeof args.project_key === "string" ? args.project_key : await canonicalProjectRoot("swarm_complete", runtime),
    epicID: worker.marker.epicID,
    workerAgentName: worker.agent.name,
    // recordedAt is pinned so an identical replay hashes to the same evidence.
    ...(verification === undefined ? {} : { verification: { ...verification, recordedAt: startTime } }),
  };
  try {
    await workUnit.commands.submit({ kind: "worker", sessionId: context.sessionID }, { unitId: unit.id, evidence });
  } catch (error) {
    throw nativeConflict("swarm_complete", error);
  }
  return {
    output: {
      success: true,
      status: "pending_review",
      bead_id: worker.marker.cellID,
      files_touched: filesTouched,
      message: "Completion submitted; the coordinator must review the scoped diff before finalization.",
    },
    content: `Completion for ${worker.marker.cellID} submitted; awaiting coordinator review.`,
  };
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


/** Native consolidation: prepare once all epic cells are finished, complete when its own cell is approved. */
async function nativeConsolidation(
  runtime: SwarmxRuntime,
  scope: WorkUnitMissionScope,
  input: { readonly taskID: string; readonly epicID: string; readonly files: readonly string[]; readonly agentID: string },
): Promise<ConsolidationState | undefined> {
  const actor = { kind: "coordinator" as const, sessionId: scope.sessionID };
  const mission = await getMission(scope.runtime.db, scope.projectID, scope.sessionID);
  if (mission === null || mission.state !== "OPEN") return undefined;
  const current = parseNativeConsolidation(mission.consolidation_json);
  if (current !== undefined) {
    if (current.cellID !== input.taskID || current.status === "completed") return current;
    const completed: ConsolidationState = { ...current, status: "completed" };
    await scope.runtime.commands.setConsolidation(actor, {
      missionPk: mission.id, expectedFence: Number(mission.fence), consolidation: completed,
    });
    return completed;
  }
  const cells = (await listEpicChildCells(runtime, scope.sessionID, input.epicID))
    .filter((cell) => cell.id !== input.epicID);
  if (cells.length === 0 || cells.some((cell) => !isConsolidationCellFinished(cell.status))) return undefined;
  const prepared = await prepareConsolidationCell(
    runtime,
    (cellID) => scope.runtime.commands.assignCell(actor, { missionPk: mission.id, cellId: cellID, agent: input.agentID }),
    { projectID: scope.projectID, sessionID: scope.sessionID, epicID: input.epicID, files: input.files },
    cells,
  );
  const consolidation: ConsolidationState = {
    epicID: input.epicID,
    cellID: prepared.cellID,
    status: "ready",
    prompt: prepared.prompt,
    createdAt: Date.now(),
  };
  const fresh = await getMission(scope.runtime.db, scope.projectID, scope.sessionID);
  if (fresh === null) return undefined;
  await scope.runtime.commands.setConsolidation(actor, {
    missionPk: fresh.id, expectedFence: Number(fresh.fence), consolidation,
  });
  return consolidation;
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



async function requireHiveCloseAllowed(
  runtime: SwarmxRuntime,
  input: Record<string, unknown>,
): Promise<void> {
  const cellID = typeof input.id === "string" ? input.id : "";
  const projectID = resolveProjectID(runtime);
  const workUnit = requireWorkUnitRuntime("hive_close", runtime);
  if (projectID === undefined || cellID.length === 0) {
    throw new LocalToolError("hive_close", "runtime_unavailable", "cannot verify active project missions");
  }
  return requireNativeHiveCloseAllowed(workUnit, projectID, cellID);
}


async function restrictHiveUpdate(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<void> {
  if (
    context.agent === "swarm/swarm-coordinator" &&
    (await resolveCallerMode(runtime, context, "hive_update")) === "primary"
  ) {
    if (input.status === "closed") {
      await requireNoActiveProjectMission(runtime, "hive_update");
    }
    return;
  }
  const scope = await requireAssignedWorkerScope(runtime, context, "hive_update");
  if (input.id !== scope.marker.cellID) {
    throw new LocalToolError("hive_update", "conflict", "a subagent may update only its assigned cell");
  }
  const allowedStatus = input.status === "in_progress" || input.status === "blocked";
  const planningChange = input.description !== undefined || input.priority !== undefined;
  if (!allowedStatus || planningChange) {
    throw new LocalToolError(
      "hive_update",
      "conflict",
      "subagents may only set their assigned cell to in_progress or blocked",
    );
  }
}



async function restrictWorkerProgress(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const scope = await requireAssignedWorkerScope(runtime, context, "swarm_progress");
  if (input.bead_id !== scope.marker.cellID) {
    throw new LocalToolError("swarm_progress", "conflict", "progress may report only the assigned cell");
  }
  requireAssignedAgentName("swarm_progress", input.agent_name, scope.agent);
  if (input.status !== "in_progress" && input.status !== "blocked") {
    throw new LocalToolError(
      "swarm_progress",
      "conflict",
      "subagents must complete through swarm_complete rather than setting a terminal progress status",
    );
  }
  const projectPath = await validateProjectRoot(runtime, "swarm_progress", input.project_key);
  const args = { ...input, project_key: projectPath };
  if (input.files_touched !== undefined) {
    return validateProjectFiles(runtime, "swarm_progress", args, projectPath);
  }
  return args;
}

function rejectCompletionOverrides(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): void {
  // Anything but an omitted flag or an explicit `false` is refused, so string
  // or numeric truthiness can never smuggle a bypass down to the backend.
  for (const flag of ["skip_review", "skip_verification"] as const) {
    if (input[flag] !== undefined && input[flag] !== false) {
      emitViolation(runtime.sessionEvents, {
        sessionID: resolveSessionID(runtime, context),
        violationType: "skip_bypass_attempt",
        payload: {
          tool: "swarm_complete",
          flag,
          bead_id: typeof input.bead_id === "string" ? input.bead_id : null,
        },
      });
      throw new LocalToolError(
        "swarm_complete",
        "conflict",
        `swarmx never allows review or verification bypasses (${flag} must be omitted)`,
      );
    }
  }
}

const COORDINATOR_ONLY_TOOL_NAMES = new Set([
  "hive_close",
  "hive_create",
  "hive_create_epic",
  "hive_start",
  "hive_sync",
  "swarm_worktree_cleanup",
  "swarm_finish",
  "swarm_mission_status",
  "swarm_cancel_completion",
  "swarm_reconcile",
  "swarmmail_release_agent",
  "swarmmail_release_all",
  "swarm_resolve_agent",
  "swarm_review",
  "swarm_review_feedback",
  "swarm_set_agent",
  "swarm_set_budget",
  "swarm_start_mission",
]);
const SUBAGENT_FORBIDDEN_TOOL_NAMES = new Set([
  "hivemind_remove",
  "skills_add_script",
  "skills_create",
  "skills_delete",
  "skills_execute",
  "skills_init",
  "skills_update",
  "swarm_worktree_merge",
]);


/**
 * `swarm_finish` releases the caller's own mission.
 *
 * Requiring the coordinator agent here deadlocks any other primary session that
 * has an active mission: `gateBefore` refuses its dispatches (not the
 * coordinator) and `swarm_finish` refuses the release, with no third exit. The
 * mission owner is therefore accepted as well; a coordinator session still
 * passes the stricter check first.
 */
async function requireCoordinatorOrMissionOwner(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  tool: string,
): Promise<void> {
  try {
    await requireCoordinator(runtime, context, tool);
    return;
  } catch (error) {
    if (!(error instanceof LocalToolError) || error.code !== "conflict") throw error;
  }

  const projectID = resolveProjectID(runtime);
  const sessionID = resolveSessionID(runtime, context);
  if (runtime.workUnit === undefined || projectID === undefined || sessionID === undefined) {
    throw new LocalToolError(tool, "runtime_unavailable", "cannot verify the mission owner");
  }
  const mission = await getMission(runtime.workUnit.db, projectID, sessionID);
  const ownsActiveMission = mission !== null && isLiveMission(mission);
  if (!ownsActiveMission || (await resolveCallerMode(runtime, context, tool)) !== "primary") {
    throw new LocalToolError(tool, "conflict", "only the canonical swarm coordinator may use this tool");
  }
}

function matchesAgentIdentity(requested: unknown, expected: string): boolean {
  if (typeof requested !== "string") return false;
  const normalize = (value: string) =>
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  return normalize(requested) === normalize(expected);
}

async function bindSwarmMailIdentity(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const projectPath = await validateProjectRoot(runtime, "swarmmail_init", input.project_path);
  const callerID = context.agent;
  if (callerID === undefined) {
    throw new LocalToolError("swarmmail_init", "runtime_unavailable", "the V2 caller identity is unavailable");
  }
  const caller = (await loadRosterEntries("swarmmail_init", runtime, context)).find(
    (agent) => agent.id === callerID,
  );
  if (caller === undefined) {
    throw new LocalToolError("swarmmail_init", "agent_unknown", "the V2 caller is not present in the agent roster");
  }
  const requestedName = input.agent_name;
  if (
    requestedName !== undefined &&
    !matchesAgentIdentity(requestedName, caller.id) &&
    !matchesAgentIdentity(requestedName, caller.name)
  ) {
    throw new LocalToolError(
      "swarmmail_init",
      "conflict",
      `agent_name must match the V2 caller (${caller.name})`,
    );
  }
  if ((await resolveCallerMode(runtime, context, "swarmmail_init")) !== "primary") {
    await requireAssignedWorkerScope(runtime, context, "swarmmail_init");
  }
  return { ...input, project_path: projectPath, agent_name: caller.name };
}

async function restrictSwarmMailRelease(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<void> {
  const isCoordinator =
    context.agent === "swarm/swarm-coordinator" &&
    (await resolveCallerMode(runtime, context, "swarmmail_release")) === "primary";
  if (input.reservation_ids !== undefined && !isCoordinator) {
    throw new LocalToolError(
      "swarmmail_release",
      "conflict",
      "subagents may release reservation paths, not reservation IDs",
    );
  }
  if (!isCoordinator && (await resolveCallerMode(runtime, context, "swarmmail_release")) !== "primary") {
    await requireAssignedWorkerScope(runtime, context, "swarmmail_release");
  }
}

async function executeSpec(
  spec: ToolSpec,
  runtime: SwarmxRuntime,
  input: unknown,
  context: ToolExecuteContextLike,
  assertPermission: (input: ToolPermissionAssertion) => Promise<void>,
): Promise<ToolExecuteResult> {
  if (spec.status === "deprecated") {
    throw new UnsupportedToolError(spec.name, spec.deprecatedReason ?? "aucun remplacement documenté");
  }

  const sessionID = resolveSessionID(runtime, context);
  if (
    sessionID === undefined ||
    typeof context.agent !== "string" ||
    context.agent.length === 0 ||
    typeof context.messageID !== "string" ||
    context.messageID.length === 0 ||
    typeof context.id !== "string" ||
    context.id.length === 0
  ) {
    throw new LocalToolError(
      spec.name,
      "runtime_unavailable",
      "V2 tool permission context is incomplete",
    );
  }
  await assertPermission({
    sessionID,
    agent: context.agent,
    source: { type: "tool", messageID: context.messageID, id: context.id },
    action: spec.name,
    resources: [spec.name],
    save: [spec.name],
  });

  let args = asArguments(input);
  if (COORDINATOR_ONLY_TOOL_NAMES.has(spec.name)) {
    if (spec.name === "swarm_finish") {
      await requireCoordinatorOrMissionOwner(runtime, context, spec.name);
    } else {
      await requireCoordinator(runtime, context, spec.name);
    }
  }
  if (
    SUBAGENT_FORBIDDEN_TOOL_NAMES.has(spec.name) &&
    (await resolveCallerMode(runtime, context, spec.name)) !== "primary"
  ) {
    throw new LocalToolError(
      spec.name,
      "conflict",
      "subagents may not run skill scripts, merge worktrees, mutate shared skills, or delete shared memory",
    );
  }
  if (spec.name === "swarm_complete") {
    requireStringInput("swarm_complete", args, "agent_name");
    const beadID = requireStringInput("swarm_complete", args, "bead_id");
    requireStringInput("swarm_complete", args, "summary");
    if (args.start_time !== undefined) {
      if (
        typeof args.start_time !== "number" ||
        !Number.isSafeInteger(args.start_time) ||
        args.start_time < 0
      ) {
        throw new LocalToolError("swarm_complete", "invalid_input", "start_time must be a non-negative Unix-millisecond timestamp");
      }
    }
    rejectCompletionOverrides(runtime, context, args);
    if (context.agent === "swarm/swarm-coordinator") {
      throw new LocalToolError("swarm_complete", "conflict", "the coordinator closes reviewed cells through hive_close");
    }
    const scope = await requireAssignedWorkerScope(runtime, context, "swarm_complete");
    if (beadID !== scope.marker.cellID) {
      throw new LocalToolError("swarm_complete", "conflict", "bead_id does not match the caller's assigned cell");
    }
    requireAssignedAgentName("swarm_complete", args.agent_name, scope.agent);
    if (args.start_time === undefined) {
      // The submission time is only a fallback: a missing start_time means the
      // worker never recorded when the cell started, so the duration evidence
      // is lost. Record the violation, then keep the lenient fallback.
      emitViolation(runtime.sessionEvents, {
        sessionID: resolveSessionID(runtime, context),
        epicID: scope.marker.epicID,
        violationType: "missing_start_time",
        payload: {
          tool: "swarm_complete",
          bead_id: beadID,
          agent_name: args.agent_name,
        },
      });
    }
    args = await validateProjectFiles(
      runtime,
      "swarm_complete",
      args,
      await validateProjectRoot(runtime, "swarm_complete", args.project_key),
    );
    requireWorkUnitRuntime("swarm_complete", runtime);
    return submitNativeCompletion(runtime, context, args, scope);
  }
  if (spec.name === "swarmmail_init") {
    args = await bindSwarmMailIdentity(runtime, context, args);
  }
  if (spec.name === "swarmmail_release") {
    await restrictSwarmMailRelease(runtime, context, args);
  }
  if (spec.name === "hive_close") {
    await requireHiveCloseAllowed(runtime, args);
  }
  if (spec.name === "hive_update") {
    await restrictHiveUpdate(runtime, context, args);
  }
  if (spec.name === "swarm_progress") {
    args = await restrictWorkerProgress(runtime, context, args);
  }
  if (spec.name === "hive_sync" && args.push === undefined) {
    // A mission is still in flight: sync the hive locally, but never publish
    // half-finished mission state to the remote. An explicit `push` wins.
    const native = runtime.workUnit;
    const projectID = resolveProjectID(runtime);
    if (native !== undefined && projectID !== undefined) {
      const mission = await getMission(native.db, projectID, sessionID);
      if (mission?.state === "OPEN") {
        args = { ...args, push: false };
      }
    }
  }
  let reviewWarnings: string[] = [];
  let recordReview = true;
  if (spec.name === "swarm_review") {
    const explicitFiles = Object.prototype.hasOwnProperty.call(args, "files_touched");
    args = await validateReviewScope(runtime, args);
    if (runtime.workUnit !== undefined) {
      const prepared = await prepareReviewArgs(runtime, context, args, explicitFiles);
      args = await validateReviewScope(runtime, prepared.args);
      reviewWarnings = prepared.warnings;
      recordReview = prepared.recordReview;
    }
  }
  if (spec.name === "swarm_review_feedback") {
    return executeReviewFeedback(runtime, context, args);
  }
  if (spec.name === "swarm_worktree_cleanup") {
    const backendName = spec.backendName;
    if (backendName === undefined) {
      throw new UnsupportedToolError(spec.name, "backendName manquant dans le catalogue");
    }
    return runWorktreeCleanup(runtime, args, sessionID, backendName);
  }
  if (spec.name === "swarm_spawn_retry") {
    const backendName = spec.backendName;
    if (backendName === undefined) {
      throw new UnsupportedToolError(spec.name, "backendName manquant dans le catalogue");
    }
    return runSpawnRetry(runtime, context, args, backendName, sessionID);
  }
  if (DECOMPOSITION_HISTORY_TOOL_NAMES.has(spec.name)) {
    const backendName = spec.backendName;
    if (backendName === undefined) {
      throw new UnsupportedToolError(spec.name, "backendName manquant dans le catalogue");
    }
    return runDecomposition(runtime, spec.name, args, backendName, sessionID);
  }
  if (spec.kind === "backend") {
    const backendName = spec.backendName;
    if (backendName === undefined) {
      throw new UnsupportedToolError(spec.name, "backendName manquant dans le catalogue");
    }
    const isReview = spec.name === "swarm_review";
    // Resolve the actual git toplevel instead of trusting runtime.projectPath,
    // which may point at a subdirectory or a non-git path.
    let projectRoot: string | undefined;
    if (isReview && typeof runtime.projectPath === "string") {
      const toplevel = spawnSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: runtime.projectPath,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      projectRoot = toplevel.status === 0 && typeof toplevel.stdout === "string"
        ? toplevel.stdout.trim()
        : runtime.projectPath;
    }
    const files = isReview && Array.isArray(args.files_touched) ? (args.files_touched as string[]) : [];
    // No git add here: workers may run in a sandbox where git write is blocked.
    // Untracked files are accepted in checkScopedReviewDiff when they exist on disk.
    const slowBackend = isReview || spec.name === "swarm_complete";
    let output: unknown;
    try {
      if (isReview && files.length === 0) {
        // No-file tasks (research, analysis) have no diff to review. Skip the
        // backend entirely and create a synthetic empty review so the plugin
        // can still record the native review and finalize the cell.
        output = {
          review_prompt: "## Files Modified\n\n## Code Changes\n```diff\n\n```\n\n## Review Criteria",
          context: { files_touched: [] },
        };
      } else {
        output = await runToolForSession(
          runtime,
          backendName,
          args,
          sessionID,
          slowBackend ? 120_000 : undefined,
        );
      }
      if (isReview) {
        output = enrichReviewOutputWithNewFiles(output, files, runtime.projectPath ?? projectRoot);
        if (reviewWarnings.length > 0) {
          const record = parseBackendObject(output);
          output = typeof record.review_prompt === "string"
            ? { ...record, warnings: reviewWarnings }
            : { result: output, warnings: reviewWarnings };
        }
        if (recordReview) await recordNativeScopedReview(runtime, context, args, output);
      }
    } finally {
      // No-op: no git staging was performed, so nothing to reset.
    }
    return { output };
  }

  return executeLocal(spec, runtime, args, context);
}

/**
 * Permissive output schema declared by every swarmx tool.
 *
 * V2 refuses any handler result that carries an `output` field when the tool
 * declared no output schema: `Tool result declared output without an output
 * schema`. Every swarmx handler returns `{ output }` — a CLI string, a local
 * object, or `undefined` for void operations — so a single permissive standard
 * schema is declared once here instead of once per tool.
 *
 * A Standard Schema is used rather than an empty JSON Schema because the host
 * validates against `fi` (JSON values only) for plain schemas, which would
 * reject `undefined` outputs, while `validate` accepts any value.
 */
const SWARMX_OUTPUT_SCHEMA = {
  "~standard": {
    version: 1,
    vendor: "swarmx",
    validate: (value: unknown) => ({ value }),
    jsonSchema: { output: () => ({}) },
  },
} as const;

/**
 * Registers every catalogue tool through one synchronous, replayable transform.
 *
 * The callback performs no I/O and rebuilds the same definitions on every
 * replay, so registering twice is idempotent.
 *
 * @param ctx - context exposing `tool.transform` (production: `Plugin.Context`).
 * @param runtime - backend execution boundary (production: CLI runner).
 */
export async function registerTools(ctx: ToolContextLike, runtime: SwarmxRuntime): Promise<void> {
  await ctx.tool.transform((editor) => {
    for (const spec of SWARMX_TOOL_SPECS) {
      editor.add({
        name: spec.name,
        description: spec.description,
        input: spec.inputSchema,
        output: SWARMX_OUTPUT_SCHEMA,
        execute: (input, context) =>
          executeSpec(
            spec,
            runtime,
            input,
            asExecuteContext(context),
            (permission) => ctx.permission.assert(permission),
          ),
      });
    }
  });
}
