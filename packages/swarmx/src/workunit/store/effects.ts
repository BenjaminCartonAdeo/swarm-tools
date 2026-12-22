import type { DatabaseAdapter } from "swarm-mail";
import type { WorkUnit } from "../schema.js";
import { EffectReplayConflictError, EffectsNotSettledError, FenceConflictError } from "./errors.js";
import { isRecord } from "./shared.js";
import { recordReplayedTransition, transitionWorkUnit } from "./transitions.js";
import type { ReviewEffectSpec, WorkUnitPatch } from "./types.js";
import { getWorkUnit } from "./unit.js";

/**
 * Inserts deterministic review effects guarded by the IN_REVIEW state/fence. Replay verifies the
 * exact operation_id/request_json/unit_fence of rows that already exist.
 */
export async function insertReviewEffects(
  db: DatabaseAdapter,
  input: { unitId: string; reviewFence: number; effects: readonly ReviewEffectSpec[] },
): Promise<void> {
  for (const effect of input.effects) {
    await db.query(
      `INSERT INTO swarmx_effects (effect_id, unit_id, kind, mandatory, operation_id, unit_fence, state, request_json, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, 'pending', ?, ?
       WHERE EXISTS (SELECT 1 FROM swarmx_work_units WHERE id = ? AND state = 'IN_REVIEW' AND fence = ?)
       ON CONFLICT DO NOTHING`,
      [effect.effectId, input.unitId, effect.kind, effect.mandatory ? 1 : 0, effect.operationId, effect.unitFence,
        effect.requestJson, Date.now(), input.unitId, input.reviewFence],
    );
    const existing = await db.query("SELECT * FROM swarmx_effects WHERE effect_id = ?", [effect.effectId]);
    const row: unknown = existing.rows[0];
    if (!isRecord(row)) throw new FenceConflictError(input.unitId, "IN_REVIEW", input.reviewFence);
    if (row.unit_id !== input.unitId || row.kind !== effect.kind || row.operation_id !== effect.operationId
      || row.request_json !== effect.requestJson || Number(row.unit_fence) !== effect.unitFence) {
      throw new EffectReplayConflictError(effect.effectId);
    }
  }
}

export async function finalizeAfterEffect(
  db: DatabaseAdapter,
  input: { unitId: string; unitFence: number },
  from: "PUBLISHING" | "RETURNING",
  to: "DONE" | "CHANGES_REQUESTED",
  kind: "backend_complete" | "backend_feedback",
): Promise<WorkUnit> {
  const patch: WorkUnitPatch = kind === "backend_complete" ? { kind: "finalize" } : { kind: "finalize_return" };
  try {
    return await transitionWorkUnit(db, {
      unitId: input.unitId,
      expectedState: from,
      unitFence: input.unitFence,
      nextState: to,
      patch,
      guard: {
        sql: "EXISTS (SELECT 1 FROM swarmx_effects e WHERE e.unit_id = swarmx_work_units.id AND e.kind = ? AND e.state = 'succeeded' AND e.unit_fence = ?)",
        params: [kind, input.unitFence],
      },
    });
  } catch (error) {
    if (!(error instanceof FenceConflictError)) throw error;
    const current = await getWorkUnit(db, input.unitId);
    if (current !== null && current.state === to && current.fence === input.unitFence + 1) {
      await recordReplayedTransition(db, { unit: current, from, patch });
      return current;
    }
    if (current !== null && current.state === from && current.fence === input.unitFence) {
      throw new EffectsNotSettledError(input.unitId);
    }
    throw error;
  }
}

/** Fenced PUBLISHING -> DONE, only after the completion effect succeeded. */
export function finalizePublish(db: DatabaseAdapter, input: { unitId: string; unitFence: number }): Promise<WorkUnit> {
  return finalizeAfterEffect(db, input, "PUBLISHING", "DONE", "backend_complete");
}

/** Fenced RETURNING -> CHANGES_REQUESTED, only after the feedback effect succeeded. */
export function finalizeReturn(db: DatabaseAdapter, input: { unitId: string; unitFence: number }): Promise<WorkUnit> {
  return finalizeAfterEffect(db, input, "RETURNING", "CHANGES_REQUESTED", "backend_feedback");
}
