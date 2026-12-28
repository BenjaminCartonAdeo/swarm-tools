/**
 * Per-tool guards for the proxied-tool executor.
 *
 * Everything here runs before a backend, review backend, special dispatch or
 * local handler: identity binding, the coordinator/subagent capability rules,
 * the completion-flow validation and the per-tool argument rewrites. The
 * submission of a completion stays in `proxy-backend.ts`; `proxy.ts` keeps only
 * the deprecated throw, the call-context/permission checks and the routing.
 */
import { getMission, listUnits } from "../workunit/mission";
import { readReviewFeedback } from "../workunit/review-feedback";
import { renderReviewFeedbackSection } from "../workunit/review-feedback-section";
import { loadCellSpec, saveCellSpec } from "../workunit/specs";
import type { CellSpec } from "../start/types.js";
import { attachHistorySummary, injectHistoryContext, queryDecompositionHistory } from "../history";
import {
  agentProtocolMode,
  canonicalAgentID,
  cellMarker,
  parseRetryRootCause,
  renderRetryRootCause,
  RetryCauseError,
  stripMarkers,
} from "../roster";
import { classifyFailure } from "../workunit/failure-class.js";
import { emitViolation } from "../session-events";
import {
  LocalToolError,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
  type ToolSpec,
} from "../types";
import { asArguments, parseBackendJson, requireStringInput } from "./errors";
import {
  isLiveMission,
  latestCellUnit,
  loadRosterEntries,
  requireAssignedAgentName,
  requireAssignedWorkerScope,
  requireCoordinator,
  requireNativeHiveCloseAllowed,
  requireNoActiveScan,
  requireWorkUnitRuntime,
  resolveCallerMode,
  resolveProjectID,
  resolveSessionID,
  runToolForSession,
  validateProjectFiles,
  validateProjectRoot,
} from "./runtime";

/** Root-cause argument names owned by the plugin; stripped before the backend call. */
const RETRY_CAUSE_ARG_NAMES = ["failure_reason", "failed_command", "error_excerpt"] as const;

/** Maximum transient retries per cell; contract/environment failures never retry. */
export const MAX_TRANSIENT_RETRIES = 3;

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
export const DECOMPOSITION_HISTORY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "swarm_decompose",
  "swarm_plan_prompt",
]);

/**
 * Runs a decomposition tool with related hive history injected.
 *
 * The lookup is advisory: zero hits (or a failed lookup) still run the backend,
 * and the warning travels back in the result `history` field.
 */
export async function runDecomposition(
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
 * Reads the failed attempt's review feedback and renders it for the retry
 * prompt. Absent feedback, a missing WorkUnit runtime or an unknown cell all
 * yield `""`: the retry still runs, without a feedback section. Each empty
 * branch carries a `swarmx:` comment so a reader can tell "no feedback was
 * stored" from "the feedback could not be resolved" — silent degradation on
 * this path is the very bug the section exists to fix.
 */
async function retryFeedbackSection(
  runtime: SwarmxRuntime,
  sessionID: string,
  cellID: string,
): Promise<string> {
  const nativeRuntime = runtime.workUnit;
  const projectID = resolveProjectID(runtime);
  // swarmx: unresolved scope — no WorkUnit runtime/project, so the feedback was never read.
  if (nativeRuntime === undefined || projectID === undefined) return "";
  const mission = await getMission(nativeRuntime.db, projectID, sessionID);
  // swarmx: unresolved scope — no mission for this session, so no unit can be located.
  if (mission === null) return "";
  const units = await listUnits(nativeRuntime.db, mission.id);
  const unit = latestCellUnit(units, cellID);
  // swarmx: unresolved scope — the cell has no recorded work unit, so no feedback exists to carry.
  if (unit === undefined) return "";
  // The retry prompt must carry every correction: unbounded, unlike status views.
  const feedback = readReviewFeedback(unit, { maxChars: null });
  // swarmx: resolved scope with no feedback stored — an empty section is the correct prompt.
  return feedback === null ? "" : renderReviewFeedbackSection(feedback);
}

/**
 * Builds the retry output from the backend response, prepending the review
 * feedback section when present and rewriting the prompt.
 *
 * Guarantees exactly one canonical cell marker: the marker binds the worker
 * session to the cell (without it `swarm_complete` is refused; with two the
 * dispatch gate refuses the prompt), and the retry body may embed the previous
 * prompt, marker included.
 */
function finalizeRetryOutput(
  tool: string,
  injected: unknown,
  feedbackSection: string,
  cellID: string,
  epicID: string,
): { output: unknown; prompt: string } {
  const parsed = typeof injected === "string" ? undefined : asArguments(injected);
  const injectedPrompt =
    typeof injected === "string"
      ? injected
      : typeof parsed?.prompt === "string"
        ? parsed.prompt
        : undefined;
  if (injectedPrompt === undefined) {
    throw new LocalToolError(
      tool,
      "runtime_unavailable",
      "the retry backend returned no prompt to inject the review feedback into",
    );
  }
  const body =
    feedbackSection.length === 0 ? injectedPrompt : `${feedbackSection}\n\n${injectedPrompt}`;
  const prompt = `${cellMarker(cellID, epicID)}\n\n${stripMarkers(body).trim()}`;
  if (typeof injected === "string") return { output: prompt, prompt };
  return { output: { ...(parsed ?? {}), prompt }, prompt };
}

/**
 * Freezes the retry prompt as the cell's spec **before** it is returned.
 *
 * The retry prompt diverges from the first attempt's prompt by construction, and
 * the dispatch gate compares `swarmx_cell_specs.rendered_prompt` byte for byte.
 * The row is therefore replaced wholesale, in one write, with the exact prompt
 * the caller receives — never patched afterwards. The cell's own spec, waivers
 * and creation order are preserved so mission views stay intact.
 *
 * Skipped when no WorkUnit runtime is wired: CLI-only runtimes write nothing.
 */
async function recordRetrySpec(
  runtime: SwarmxRuntime,
  sessionID: string,
  input: { cellID: string; originalPrompt: string; files: string[] },
  prompt: string,
): Promise<void> {
  const nativeRuntime = runtime.workUnit;
  const projectID = resolveProjectID(runtime);
  if (nativeRuntime === undefined || projectID === undefined) return;
  const mission = await getMission(nativeRuntime.db, projectID, sessionID);
  if (mission === null) return;
  const existing = await loadCellSpec(nativeRuntime.db, input.cellID);
  const spec: CellSpec = existing?.spec ?? {
    key: input.cellID,
    title: `Retry ${input.cellID}`,
    description: input.originalPrompt,
    files: input.files,
    depends_on: [],
    kind: "work",
  };
  await saveCellSpec(nativeRuntime.db, {
    cellId: input.cellID,
    missionPk: existing?.missionPk ?? mission.id,
    specKey: existing?.specKey ?? input.cellID,
    spec,
    renderedPrompt: prompt,
    waived: existing?.waived ?? [],
    createdAt: existing?.createdAt ?? Date.now(),
  });
}

/**
 * Generates a retry prompt that carries the failure's root cause.
 *
 * The cause is mandatory (see {@link parseRetryRootCause}); the previous
 * review's blocking corrections are prepended to the prompt and frozen into the
 * cell spec, so the next worker can neither miss them nor be dispatched with a
 * stale prompt.
 */
function parseRetryCauseOrThrow(tool: string, input: Record<string, unknown>): ReturnType<typeof parseRetryRootCause> {
  try {
    return parseRetryRootCause(input);
  } catch (error) {
    if (error instanceof RetryCauseError) {
      throw new LocalToolError(tool, "invalid_input", error.message);
    }
    throw error;
  }
}

function classifyRetryFailure(input: Record<string, unknown>): string {
  const failureText = [input.failure_reason, input.failed_command, input.error_excerpt]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" ");
  return typeof input.failure_class === "string"
    ? input.failure_class
    : classifyFailure(failureText);
}

function assertRetryPolicy(tool: string, input: Record<string, unknown>, attempt: number): void {
  const failureClass = classifyRetryFailure(input);
  if (failureClass === "contract" || failureClass === "environment_blocked") {
    throw new LocalToolError(
      tool,
      "conflict",
      `retry refused: failure_class=${failureClass} is never retried; fix the contract or the environment prerequisite first`,
      [
        { tool: "swarm_mission_status", why: "Inspect the failed unit and its failure_class." },
        { tool: "swarm_preflight", why: "Check environment prerequisites before retrying." },
      ],
    );
  }
  const retryCount =
    typeof input.retry_count === "number" && Number.isFinite(input.retry_count)
      ? input.retry_count
      : Math.max(0, attempt - 1);
  if (retryCount >= MAX_TRANSIENT_RETRIES) {
    throw new LocalToolError(
      tool,
      "conflict",
      `retry refused: retry_count=${retryCount} reached MAX_TRANSIENT_RETRIES (${MAX_TRANSIENT_RETRIES})`,
      [
        { tool: "swarm_mission_status", why: "Review the cell's attempts and failure causes." },
        { tool: "swarm_reconcile", why: "Reconcile the mission after the retry ceiling is reached." },
      ],
    );
  }
}

async function recordRetryCause(
  runtime: SwarmxRuntime,
  sessionID: string,
  cause: ReturnType<typeof parseRetryRootCause>,
  input: { cellID: string; epicID: string; attempt: number },
): Promise<void> {
  const projectID = resolveProjectID(runtime);
  const nativeRuntime = runtime.workUnit;
  if (nativeRuntime === undefined || projectID === undefined) return;
  const mission = await getMission(nativeRuntime.db, projectID, sessionID);
  if (mission === null) return;
  await nativeRuntime.commands.recordRetryCause({ kind: "coordinator", sessionId: sessionID }, {
    missionPk: mission.id,
    cause: {
      ...cause,
      cellID: input.cellID,
      epicID: input.epicID,
      attempt: input.attempt,
      ts: new Date(runtime.now?.() ?? Date.now()).toISOString(),
    },
  });
}

export async function runSpawnRetry(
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

  const cause = parseRetryCauseOrThrow(tool, input);
  const section = renderRetryRootCause(cause);
  assertRetryPolicy(tool, input, attempt);

  const forwarded: Record<string, unknown> = { ...input };
  for (const field of RETRY_CAUSE_ARG_NAMES) delete forwarded[field];

  const output = await runToolForSession(runtime, backendName, forwarded, sessionID);
  const injected = injectRetryRootCause(tool, output, section);
  const feedbackSection = await retryFeedbackSection(runtime, sessionID, cellID);
  const finalized = finalizeRetryOutput(tool, injected, feedbackSection, cellID, epicID);
  const originalPrompt = typeof input.original_prompt === "string" ? input.original_prompt : "";
  const files = Array.isArray(input.files)
    ? input.files.filter((file): file is string => typeof file === "string")
    : [];
  await recordRetrySpec(runtime, sessionID, { cellID, originalPrompt, files }, finalized.prompt);
  await recordRetryCause(runtime, sessionID, cause, { cellID, epicID, attempt });

  return { output: finalized.output };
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
  "swarm_worker_result",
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
export async function requireCoordinatorOrMissionOwner(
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

/**
 * True when the caller is the mission's coordinator.
 *
 * The coordinator is not a fixed role name: it is the primary agent that owns
 * the mission session. This replaces the hardcoded `build`/`plan`/
 * `swarm-coordinator` role list so a renamed or custom primary agent
 * coordinates the same mission.
 */
async function isMissionCoordinator(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  tool: string,
): Promise<boolean> {
  const projectID = resolveProjectID(runtime);
  const sessionID = resolveSessionID(runtime, context);
  if (runtime.workUnit === undefined || projectID === undefined || sessionID === undefined) {
    return false;
  }
  if ((await resolveCallerMode(runtime, context, tool)) !== "primary") return false;
  const mission = await getMission(runtime.workUnit.db, projectID, sessionID);
  return mission !== null && isLiveMission(mission);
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
  const roster = await loadRosterEntries("swarmmail_init", runtime, context);
  const canonicalCallerID = canonicalAgentID(roster, callerID);
  const caller =
    canonicalCallerID === undefined
      ? undefined
      : roster.find((agent) => agent.id === canonicalCallerID);
  if (caller === undefined) {
    throw new LocalToolError("swarmmail_init", "agent_unknown", "the V2 caller is not present in the agent roster");
  }
  const requestedName = input.agent_name;
  if (
    requestedName !== undefined &&
    (typeof requestedName !== "string" || canonicalAgentID(roster, requestedName) !== caller.id)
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
  const isCoordinator = await isMissionCoordinator(runtime, context, "swarmmail_release");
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

async function restrictHiveUpdate(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<void> {
  if (await isMissionCoordinator(runtime, context, "hive_update")) {
    if (input.status === "closed") {
      await requireNoActiveScan(runtime, "hive_update");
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

/**
 * Validates and rewrites the `swarm_complete` arguments.
 *
 * The submission itself is dispatched by `dispatchSpecialTool`: keeping the
 * relay there preserves the "guards then backend" order without a second
 * signature. The override rejection runs before the scope binding (Review
 * Focus 3), and `validateProjectFiles` stays after every identity check.
 */
function assertCompletionStartTime(args: Record<string, unknown>): void {
  // start_time is optional; absence is normal and falls back to the work-unit
  // assignment time (unit.created_at) when duration is derived.
  if (args.start_time === undefined) return;
  if (
    typeof args.start_time !== "number" ||
    !Number.isSafeInteger(args.start_time) ||
    args.start_time < 0
  ) {
    throw new LocalToolError("swarm_complete", "invalid_input", "start_time must be a non-negative Unix-millisecond timestamp");
  }
}

async function rejectBrokerCompletionCaller(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  callerID: string,
): Promise<void> {
  const roster = await loadRosterEntries("swarm_complete", runtime, context);
  const canonicalID = canonicalAgentID(roster, callerID);
  const caller =
    canonicalID === undefined ? undefined : roster.find((agent) => agent.id === canonicalID);
  if (caller === undefined || agentProtocolMode(caller) !== "broker") return;
  throw new LocalToolError(
    "swarm_complete",
    "conflict",
    "this agent runs in broker mode and cannot call swarm_complete; finish with a final summary and let the coordinator record it through swarm_worker_result",
    [
      {
        tool: "swarm_worker_result",
        why: "The coordinator records a broker worker's returned result through swarm_worker_result.",
      },
    ],
  );
}

async function requireAssignedWorkerScopeOrBrokerHint(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
): Promise<Awaited<ReturnType<typeof requireAssignedWorkerScope>>> {
  try {
    return await requireAssignedWorkerScope(runtime, context, "swarm_complete");
  } catch (error) {
    // An agent denied swarm_complete (no bound work unit, typically a broker
    // worker without swarm tools) is pointed at the broker path instead of a
    // dead end: the coordinator records the returned result.
    if (
      error instanceof LocalToolError &&
      (await resolveCallerMode(runtime, context, "swarm_complete")) !== "primary"
    ) {
      throw new LocalToolError(
        "swarm_complete",
        error.code,
        `${error.message} If this agent cannot complete directly, finish with a final summary and let the coordinator record it through the broker path (swarm_worker_result).`,
      );
    }
    throw error;
  }
}

async function runCompletionFlow(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  requireStringInput("swarm_complete", args, "agent_name");
  const beadID = requireStringInput("swarm_complete", args, "bead_id");
  requireStringInput("swarm_complete", args, "summary");
  assertCompletionStartTime(args);
  rejectCompletionOverrides(runtime, context, args);
  if (await isMissionCoordinator(runtime, context, "swarm_complete")) {
    throw new LocalToolError("swarm_complete", "conflict", "the coordinator closes reviewed cells through hive_close");
  }
  const callerID = context.agent;
  if (callerID !== undefined) await rejectBrokerCompletionCaller(runtime, context, callerID);
  const scope = await requireAssignedWorkerScopeOrBrokerHint(runtime, context);
  if (beadID !== scope.marker.cellID) {
    throw new LocalToolError("swarm_complete", "conflict", "bead_id does not match the caller's assigned cell");
  }
  requireAssignedAgentName("swarm_complete", args.agent_name, scope.agent);
  // A missing start_time is normal: the backend derives duration from the
  // work-unit assignment clock (unit.created_at) without emitting a violation.
  const validated = await validateProjectFiles(
    runtime,
    "swarm_complete",
    args,
    await validateProjectRoot(runtime, "swarm_complete", args.project_key),
  );
  requireWorkUnitRuntime("swarm_complete", runtime);
  return validated;
}

/**
 * The session/agent/message/id check.
 *
 * `tool` only labels the refusal; the documented `(runtime, context)` call form
 * still returns the resolved session id.
 */
export async function assertCallContext(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  tool = "swarmx",
): Promise<string> {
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
      tool,
      "runtime_unavailable",
      "V2 tool permission context is incomplete",
    );
  }
  return sessionID;
}

/**
 * Applies every per-tool guard before any backend/special/local dispatch and
 * returns the possibly rewritten arguments.
 *
 * Guards and argument rewrites interleave per tool (rev. 2); the relative order
 * inside a tool is the pre-split order.
 */
export async function applyToolGuards(
  spec: ToolSpec,
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let guarded = args;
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
    guarded = await runCompletionFlow(runtime, context, guarded);
  }
  if (spec.name === "swarmmail_init") {
    guarded = await bindSwarmMailIdentity(runtime, context, guarded);
  }
  if (spec.name === "swarmmail_release") {
    await restrictSwarmMailRelease(runtime, context, guarded);
  }
  if (spec.name === "hive_close") {
    const cellID = typeof guarded.id === "string" ? guarded.id : "";
    const projectID = resolveProjectID(runtime);
    const workUnit = requireWorkUnitRuntime("hive_close", runtime);
    if (projectID === undefined || cellID.length === 0) {
      throw new LocalToolError("hive_close", "runtime_unavailable", "cannot verify active project missions");
    }
    await requireNativeHiveCloseAllowed(workUnit, projectID, cellID);
  }
  if (spec.name === "hive_update") {
    await restrictHiveUpdate(runtime, context, guarded);
  }
  if (spec.name === "swarm_progress") {
    guarded = await restrictWorkerProgress(runtime, context, guarded);
  }
  if (spec.name === "hive_sync" && guarded.push === undefined) {
    // A mission is still in flight: sync the hive locally, but never publish
    // half-finished mission state to the remote. An explicit `push` wins.
    const native = runtime.workUnit;
    const projectID = resolveProjectID(runtime);
    const sessionID = resolveSessionID(runtime, context);
    if (native !== undefined && projectID !== undefined && sessionID !== undefined) {
      const mission = await getMission(native.db, projectID, sessionID);
      if (mission?.state === "OPEN") {
        guarded = { ...guarded, push: false };
      }
    }
  }
  return guarded;
}
