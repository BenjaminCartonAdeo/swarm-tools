/**
 * Proxied-tool executor: permission assertion, per-tool guards, and routing to
 * the backend runner, the review backend, or the local dispatcher.
 *
 * Behaviour is unchanged from the pre-split `catalog.ts` (Task 6, pass C2).
 */
import { getMission } from "../workunit/mission";
import { attachHistorySummary, injectHistoryContext, queryDecompositionHistory } from "../history";
import {
  parseRetryRootCause,
  renderRetryRootCause,
  RetryCauseError,
} from "../roster";
import { emitViolation } from "../session-events";
import {
  LocalToolError,
  UnsupportedToolError,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
  type ToolPermissionAssertion,
  type ToolSpec,
} from "../types";
import {
  asArguments,
  nativeConflict,
  parseBackendJson,
  requireStringInput,
} from "./errors";
import { runWorktreeCleanup } from "./inspect";
import { executeReviewFeedback, parseWorkerVerification, runReviewBackend } from "./review";
import {
  canonicalProjectRoot,
  isLiveMission,
  loadRosterEntries,
  nativeWorkerUnit,
  requireAssignedAgentName,
  requireAssignedWorkerScope,
  requireCoordinator,
  requireNativeHiveCloseAllowed,
  requireNoActiveProjectMission,
  requireWorkUnitRuntime,
  resolveCallerMode,
  resolveProjectID,
  resolveSessionID,
  runToolForSession,
  validateProjectFiles,
  validateProjectRoot,
} from "./runtime";
import type { AssignedWorkerScope } from "./runtime";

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

// ---------------------------------------------------------------------------
// Native WorkUnit completion routing (Task 13d2).
// Writes go through actor-checked MissionCommands only.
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

/** Local dispatch for `spec.kind === "local"`; injected by `registerTools`. */
export type LocalDispatcher = (
  spec: ToolSpec,
  runtime: SwarmxRuntime,
  input: Record<string, unknown>,
  context: ToolExecuteContextLike,
) => Promise<ToolExecuteResult>;

export async function executeSpec(
  spec: ToolSpec,
  runtime: SwarmxRuntime,
  input: unknown,
  context: ToolExecuteContextLike,
  assertPermission: (input: ToolPermissionAssertion) => Promise<void>,
  executeLocal: LocalDispatcher,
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
  if (spec.name === "swarm_review") {
    return runReviewBackend(spec, runtime, context, args, sessionID);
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
    const slowBackend = spec.name === "swarm_complete";
    let output: unknown;
    try {
      output = await runToolForSession(
        runtime,
        backendName,
        args,
        sessionID,
        slowBackend ? 120_000 : undefined,
      );
    } finally {
      // No-op: no git staging was performed, so nothing to reset.
    }
    return { output };
  }

  return executeLocal(spec, runtime, args, context);
}
