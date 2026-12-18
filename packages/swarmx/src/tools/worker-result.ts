/**
 * `swarm_worker_result`: records a broker worker's returned result as
 * completion evidence.
 *
 * Broker-mode agents lack swarm tools, so they finish with a plain final
 * summary. The coordinator captures that response here; the unit transitions
 * BOUND -> SUBMITTED through the actor-checked mission command, after which the
 * ordinary `swarm_review` scoped-diff flow applies.
 */
import {
  LocalToolError,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
} from "../types";
import { listUnits } from "../workunit/mission";
import { loadCellSpec } from "../workunit/specs";
import { emitDecision } from "../session-events";
import { parseWorkerVerification } from "./review/diff";
import { nativeConflict, requireStringInput } from "./errors";
import {
  canonicalProjectRoot,
  latestCellUnit,
  requireCoordinator,
  requireOpenNativeMission,
} from "./runtime";

const TOOL = "swarm_worker_result";
/** Bound for the optional raw worker response stored in evidence. */
const MAX_RESULT_CHARS = 20_000;

function parseStartTime(input: Record<string, unknown>): number | undefined {
  const value = input.start_time;
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new LocalToolError(
      TOOL,
      "invalid_input",
      "start_time must be a non-negative Unix-millisecond timestamp",
    );
  }
  return value;
}

function parseFilesTouchedInput(input: Record<string, unknown>): string[] | undefined {
  const value = input.files_touched;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new LocalToolError(TOOL, "invalid_input", "files_touched must be an array of strings");
  }
  return (value as string[]).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

function parseRawResult(input: Record<string, unknown>): string | undefined {
  const value = input.result;
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new LocalToolError(TOOL, "invalid_input", "result must be a string when provided");
  }
  return value.slice(0, MAX_RESULT_CHARS);
}

export async function runWorkerResult(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  await requireCoordinator(runtime, context, TOOL);
  const scope = await requireOpenNativeMission(runtime, context, TOOL);
  const beadID = requireStringInput(TOOL, input, "bead_id");
  const summary = requireStringInput(TOOL, input, "summary");
  const unit = latestCellUnit(
    await listUnits(scope.runtime.db, scope.mission.id),
    beadID,
  );
  if (unit === undefined) {
    throw new LocalToolError(TOOL, "not_found", `no work unit exists for cell ${beadID}`);
  }
  if (unit.state !== "BOUND" && unit.state !== "SUBMITTED") {
    throw new LocalToolError(
      TOOL,
      "conflict",
      `cell ${beadID} is ${unit.state}; a broker result requires a BOUND worker unit`,
    );
  }
  if (unit.worker_agent === null) {
    throw new LocalToolError(
      TOOL,
      "conflict",
      `cell ${beadID} has no bound worker agent to attribute the broker result to`,
    );
  }

  const explicitFiles = parseFilesTouchedInput(input);
  const filesTouched =
    explicitFiles ??
    (await loadCellSpec(scope.runtime.db, beadID))?.spec.files ??
    [];
  const startTime = parseStartTime(input) ?? unit.created_at;
  const verification = parseWorkerVerification(input.verification);
  const projectPath = await canonicalProjectRoot(TOOL, runtime);
  const rawResult = parseRawResult(input);
  const evidence = {
    filesTouched,
    summary,
    startTime,
    projectPath,
    epicID: scope.mission.epic_id ?? "",
    workerAgentName: unit.worker_agent,
    ...(verification === undefined
      ? {}
      : { verification: { ...verification, recordedAt: startTime } }),
    ...(rawResult === undefined ? {} : { result: rawResult }),
  };

  try {
    await scope.runtime.commands.brokerSubmit(
      { kind: "coordinator", sessionId: scope.sessionID },
      { unitId: unit.id, evidence },
    );
  } catch (error) {
    throw nativeConflict(TOOL, error);
  }

  emitDecision(runtime.sessionEvents, {
    sessionID: scope.sessionID,
    epicID: scope.mission.epic_id ?? "",
    decisionType: "worker_result_captured",
    payload: {
      project: runtime.projectID ?? "",
      mission_id: scope.mission.mission_id,
      mission_pk: scope.mission.id,
      cell_id: beadID,
      unit_id: unit.id,
      worker_agent: unit.worker_agent,
      files_touched: filesTouched.length,
    },
  });

  return {
    output: {
      success: true,
      status: "pending_review",
      bead_id: beadID,
      files_touched: filesTouched,
      message:
        "Broker completion recorded; coordinator must review the scoped diff before finalization.",
    },
    content: `Broker completion for ${beadID} recorded; awaiting coordinator review.`,
  };
}
