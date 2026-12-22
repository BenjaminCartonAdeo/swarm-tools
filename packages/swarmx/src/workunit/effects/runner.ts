import type { DatabaseAdapter } from "swarm-mail";
import { asProjectPath } from "../../project-path.js";
import type { Mission, WorkUnit, WorkUnitEffect } from "../schema.js";
import { getWorkUnit } from "../store.js";
import { claimEffect, recordEffectResult } from "./claims.js";
import { EffectNotFoundError } from "./errors.js";
import { ambiguousOrDefinite, isClosed, reconcileClosedCell } from "./outcome.js";
import {
  effectFromRow,
  errorPayload,
  getEffect,
  getMission,
  isRecord,
  parseRequest,
  type EffectHostIdentity,
  type Outcome,
  type WorkUnitEffectPorts,
} from "./shared.js";

const SWARM_COMPLETE_TOOL = "swarm_complete";
const SWARM_REVIEW_FEEDBACK_TOOL = "swarm_review_feedback";
const HIVE_CREATE_TOOL = "hive_create";
const HIVE_START_TOOL = "hive_start";

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function rejectionMessage(value: Record<string, unknown>): string {
  return nonEmptyString(value.error) ?? nonEmptyString(value.message) ?? "backend completion rejected";
}

/** Recognises a definite rejection returned by the backend completion tool. */
function backendCompletionRejection(result: unknown): { message: string } | undefined {
  let value: unknown = result;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!isRecord(value) || value.success !== false) return undefined;
  return { message: rejectionMessage(value) };
}

async function runBackendComplete(
  unit: WorkUnit,
  request: Record<string, unknown>,
  operationId: string,
  ports: WorkUnitEffectPorts,
): Promise<Outcome> {
  if (typeof unit.cell_id !== "string" || unit.cell_id.length === 0) {
    return { state: "failed_mandatory", error: { message: "WorkUnit has no cell_id to complete" } };
  }
  const projectPath = asProjectPath(request.project_key);
  if (projectPath === undefined) {
    return { state: "failed_mandatory", error: { message: "backend_complete request has no project_key" } };
  }
  const before = await ports.readHiveCell(projectPath, unit.cell_id);
  if (before === null) {
    return {
      state: "failed_mandatory",
      error: {
        message: "Hive cell not found under project_key",
        project_key: projectPath,
        cell_id: unit.cell_id,
      },
    };
  }
  if (isClosed(before)) return reconcileClosedCell(before, operationId);
  let result: unknown;
  try {
    result = await ports.runBackendTool(SWARM_COMPLETE_TOOL, { ...request, operation_id: operationId });
  } catch (error) {
    return ambiguousOrDefinite(error);
  }
  const rejection = backendCompletionRejection(result);
  if (rejection !== undefined) return { state: "failed_mandatory", error: rejection };
  const after = await ports.readHiveCell(projectPath, unit.cell_id);
  if (isClosed(after)) return reconcileClosedCell(after, operationId);
  return { state: "unknown", error: { message: "Hive cell not closed after completion" } };
}

function cellIdFrom(result: unknown): string | null {
  if (!isRecord(result)) return typeof result === "string" ? result : null;
  for (const key of ["id", "cell_id", "cellId"]) {
    const value = result[key];
    if (typeof value === "string") return value;
  }
  return null;
}

async function runOptional(
  unit: WorkUnit,
  mission: Mission,
  effect: WorkUnitEffect,
  request: Record<string, unknown> | null,
  operationId: string,
  ports: WorkUnitEffectPorts,
): Promise<Outcome> {
  try {
    if (effect.kind === "consolidate") {
      const stored = request ?? {};
      const projectKey = asProjectPath(stored.projectKey);
      if (projectKey === undefined) {
        return { state: "failed_optional", error: { message: "Consolidate request has no projectKey" } };
      }
      const epicId = typeof stored.epicId === "string" && stored.epicId.length > 0 ? stored.epicId : mission.epic_id;
      if (typeof epicId !== "string" || epicId.length === 0) {
        return { state: "failed_optional", error: { message: "No mission epic_id to consolidate" } };
      }
      const result = await ports.prepareConsolidation({
        projectKey,
        epicId,
        unitId: typeof stored.unitId === "string" ? stored.unitId : unit.id,
      });
      return { state: "succeeded", result };
    }
    if (request === null) {
      return { state: "failed_optional", error: { message: "Missing or malformed request_json" } };
    }
    if (effect.kind.startsWith("followup:")) {
      const result = await ports.runBackendTool(HIVE_CREATE_TOOL, { ...request, operation_id: operationId });
      return { state: "succeeded", result: { cellId: cellIdFrom(result) } };
    }
    if (effect.kind === "hive_start") {
      return { state: "succeeded", result: await ports.runBackendTool(HIVE_START_TOOL, request) };
    }
    return { state: "failed_optional", error: { message: `Unknown effect kind ${effect.kind}` } };
  } catch (error) {
    return { state: "failed_optional", error: errorPayload(error) };
  }
}

async function executeEffect(
  unit: WorkUnit,
  mission: Mission,
  effect: WorkUnitEffect,
  ports: WorkUnitEffectPorts,
): Promise<Outcome> {
  const request = parseRequest(effect);
  const isMandatoryKind = effect.kind === "backend_complete" || effect.kind === "backend_feedback";
  if (!isMandatoryKind) {
    return runOptional(unit, mission, effect, request, effect.operation_id ?? effect.effect_id, ports);
  }
  // Mandatory effects never call out with an empty/guessed request or identity.
  if (request === null) {
    return { state: "failed_mandatory", error: { message: "Missing or malformed request_json" } };
  }
  if (typeof effect.operation_id !== "string" || effect.operation_id.length === 0) {
    return { state: "failed_mandatory", error: { message: "Mandatory effect has no operation_id" } };
  }
  if (effect.kind === "backend_complete") return runBackendComplete(unit, request, effect.operation_id, ports);
  try {
    const result = await ports.runBackendTool(SWARM_REVIEW_FEEDBACK_TOOL, { ...request, operation_id: effect.operation_id });
    return { state: "succeeded", result };
  } catch (error) {
    return ambiguousOrDefinite(error);
  }
}

async function orphanEffect(db: DatabaseAdapter, effect: WorkUnitEffect): Promise<WorkUnitEffect> {
  const result = await db.query(
    `UPDATE swarmx_effects SET state = 'orphaned', updated_at = ?
     WHERE effect_id = ? AND state IN ('pending', 'unknown') RETURNING *`,
    [Date.now(), effect.effect_id],
  );
  return effectFromRow(result.rows[0]) ?? (await getEffect(db, effect.effect_id)) ?? effect;
}

/**
 * Orphans every unsettled effect of a unit that can no longer settle them
 * (e.g. its lease expired and the unit went `FAILED`).
 *
 * Returns the number of effects orphaned. Idempotent: settled effects keep
 * their state and a second call finds nothing left to orphan.
 */
export async function orphanUnitEffects(db: DatabaseAdapter, unitId: string, reason: string): Promise<number> {
  const result = await db.query(
    `UPDATE swarmx_effects
     SET state = 'orphaned', error_json = COALESCE(error_json, ?), updated_at = ?
     WHERE unit_id = ? AND state IN ('pending', 'unknown', 'in_flight') RETURNING effect_id`,
    [JSON.stringify({ code: reason }), Date.now(), unitId],
  );
  return result.rows.length;
}

export async function runWorkUnitEffect(
  db: DatabaseAdapter,
  input: { effectId: string; host: EffectHostIdentity; ports: WorkUnitEffectPorts },
): Promise<WorkUnitEffect> {
  const effect = await getEffect(db, input.effectId);
  if (effect === null) throw new EffectNotFoundError(input.effectId);
  const unit = await getWorkUnit(db, effect.unit_id);
  const mission = unit === null ? null : await getMission(db, unit.mission_pk);
  const expectedUnitState = effect.kind === "backend_feedback" ? "RETURNING" : "PUBLISHING";
  if (unit === null || mission === null || unit.state !== expectedUnitState || unit.fence !== effect.unit_fence) {
    return orphanEffect(db, effect);
  }

  const claim = await claimEffect(db, {
    effectId: effect.effect_id,
    unitId: unit.id,
    expectedUnitState,
    unitFence: unit.fence,
    hostInstanceId: input.host.hostInstanceId,
    hostname: input.host.hostname,
    pid: input.host.pid,
  });
  if (claim === null) return (await getEffect(db, effect.effect_id)) ?? effect;

  let outcome: Outcome;
  try {
    outcome = await executeEffect(unit, mission, claim.effect, input.ports);
  } catch (error) {
    outcome = ambiguousOrDefinite(error);
  }
  return recordEffectResult(db, { effectId: effect.effect_id, claimToken: claim.claimToken, ...outcome });
}
