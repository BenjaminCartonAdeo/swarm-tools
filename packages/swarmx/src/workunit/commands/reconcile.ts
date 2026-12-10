import type { DatabaseAdapter } from "swarm-mail";
import {
  finalizePublish,
  finalizeReturn,
  FenceConflictError,
  getWorkUnit,
} from "../store.js";
import { listUnits } from "../mission.js";
import { nextActionsForUnit } from "../next-actions.js";
import type { Mission, WorkUnit, WorkUnitEffect } from "../schema.js";
import { isRecord } from "./json.js";
import type {
  MissionActor,
  ReconcileEffectReport,
  ReconcileOutcome,
  ReconcileUnitReport,
} from "./types.js";

/** Per-effect attempt ceiling shared by reconcile and the startup drain. */
export const DEFAULT_RECONCILE_MAX_ATTEMPTS = 5;

export interface Reconciler {
  settleEffects(
    unitId: string,
    options?: { maxAttempts?: number; waitForPeers?: boolean },
  ): Promise<{ unit: WorkUnit; effects: WorkUnitEffect[]; capped: boolean }>;
  reconcile(
    actor: MissionActor,
    input: { missionPk: string; cellId?: string; maxAttempts?: number },
  ): Promise<ReconcileUnitReport[]>;
  listEffects(unitId: string): Promise<WorkUnitEffect[]>;
}

export interface ReconcilerDeps {
  db: DatabaseAdapter;
  drain: (unitId: string) => Promise<void>;
  ownedMission: (actor: MissionActor, missionPk: string) => Promise<Mission>;
}

async function listEffects(db: DatabaseAdapter, unitId: string): Promise<WorkUnitEffect[]> {
  const result = await db.query("SELECT * FROM swarmx_effects WHERE unit_id = ? ORDER BY effect_id", [unitId]);
  return result.rows.flatMap((row) => (isRecord(row) ? [row as unknown as WorkUnitEffect] : []));
}

/**
 * Waits briefly for a concurrent reconciler's in-flight effect claim to settle.
 *
 * The claim CAS already guarantees the backend runs once; waiting means the second
 * reconciler reports the same final state instead of a stale `retry_later`.
 */
async function waitForInFlightClaims(db: DatabaseAdapter, unitId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const effects = await listEffects(db, unitId);
    if (!effects.some((effect) => effect.state === "in_flight")) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function effectError(effect: WorkUnitEffect): unknown {
  if (effect.error_json === null) return undefined;
  try {
    return JSON.parse(effect.error_json);
  } catch {
    return effect.error_json;
  }
}

export function createReconciler(deps: ReconcilerDeps): Reconciler {
  const { db, drain, ownedMission } = deps;

  /**
   * Drains a publish/return unit's effects, then finalizes it once every mandatory
   * effect succeeded. With `maxAttempts` the drain stops before the backend call when
   * any unsettled effect already reached the attempt ceiling.
   */
  async function settleEffects(
    unitId: string,
    options: { maxAttempts?: number; waitForPeers?: boolean } = {},
  ): Promise<{ unit: WorkUnit; effects: WorkUnitEffect[]; capped: boolean }> {
    const known = await getWorkUnit(db, unitId);
    if (known === null) throw new FenceConflictError(unitId, "PUBLISHING", -1);
    if (known.state !== "PUBLISHING" && known.state !== "RETURNING") {
      return { unit: known, effects: await listEffects(db, unitId), capped: false };
    }
    if (options.waitForPeers === true) await waitForInFlightClaims(db, unitId);
    const maxAttempts = options.maxAttempts ?? Number.POSITIVE_INFINITY;
    const before = await listEffects(db, unitId);
    // `claimEffect` increments `attempt`; checking before the drain is what stops at the cap.
    const capped = before.some((effect) => effect.state !== "succeeded" && Number(effect.attempt) >= maxAttempts);
    if (!capped) await drain(unitId);
    const effects = capped ? before : await listEffects(db, unitId);
    if (!capped && effects.some((effect) => effect.state === "in_flight")) {
      // A peer reconciler claimed the effect between our pre-check and our drain.
      await waitForInFlightClaims(db, unitId);
    }
    const settledEffects = capped ? before : await listEffects(db, unitId);
    const expected = known.state;
    const targetKind = expected === "PUBLISHING" ? "backend_complete" : "backend_feedback";
    const targetSucceeded = settledEffects.some((effect) => effect.kind === targetKind && effect.state === "succeeded");
    const mandatorySettled = settledEffects
      .filter((effect) => Boolean(effect.mandatory))
      .every((effect) => effect.state === "succeeded");
    let current = (await getWorkUnit(db, unitId)) ?? known;
    if (!capped && current.state === expected && targetSucceeded && mandatorySettled) {
      try {
        current = expected === "PUBLISHING"
          ? await finalizePublish(db, { unitId, unitFence: current.fence })
          : await finalizeReturn(db, { unitId, unitFence: current.fence });
      } catch (error) {
        // A concurrent reconciler finalized first: adopt its state instead of failing.
        const fresh = await getWorkUnit(db, unitId);
        if (fresh === null || fresh.state === expected) throw error;
        current = fresh;
      }
    }
    return { unit: (await getWorkUnit(db, unitId)) ?? current, effects: await listEffects(db, unitId), capped };
  }

  /** Settles every unit the mission parked in PUBLISHING or RETURNING (latest attempt per cell). */
  async function reconcile(
    actor: MissionActor,
    input: { missionPk: string; cellId?: string; maxAttempts?: number },
  ): Promise<ReconcileUnitReport[]> {
    const mission = await ownedMission(actor, input.missionPk);
    const maxAttempts = input.maxAttempts ?? DEFAULT_RECONCILE_MAX_ATTEMPTS;
    const units = (await listUnits(db, mission.id)).filter((unit) =>
      (unit.state === "PUBLISHING" || unit.state === "RETURNING") &&
      (input.cellId === undefined || unit.cell_id === input.cellId));
    const latest = new Map<string, WorkUnit>();
    for (const unit of units) {
      const key = unit.cell_id ?? unit.id;
      const previous = latest.get(key);
      if (previous === undefined || Number(unit.attempt_no) > Number(previous.attempt_no)) {
        latest.set(key, unit);
      }
    }
    const reports: ReconcileUnitReport[] = [];
    for (const unit of [...latest.values()].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))) {
      const stateBefore = unit.state;
      const settled = await settleEffects(unit.id, { maxAttempts, waitForPeers: true });
      const stateAfter = settled.unit.state;
      const effects: ReconcileEffectReport[] = settled.effects.map((effect) => ({
        kind: effect.kind,
        state: effect.state,
        attempt: Number(effect.attempt),
        ...(effect.error_json === null ? {} : { error: effectError(effect) }),
      }));
      const finalized = stateAfter !== stateBefore && (stateAfter === "DONE" || stateAfter === "CHANGES_REQUESTED");
      const failedMandatory = settled.effects.some((effect) => Boolean(effect.mandatory) && effect.state === "failed_mandatory");
      const exhausted = settled.capped
        || settled.effects.some((effect) => effect.state !== "succeeded" && Number(effect.attempt) >= maxAttempts);
      const outcome: ReconcileOutcome = failedMandatory || exhausted ? "needs_human" : finalized ? "completed" : "retry_later";
      reports.push({
        unitId: unit.id,
        cellId: unit.cell_id,
        stateBefore,
        stateAfter,
        effects,
        outcome,
        nextActions: nextActionsForUnit({ id: unit.id, state: stateAfter, cell_id: unit.cell_id }, effects),
      });
    }
    return reports;
  }

  return {
    settleEffects,
    reconcile,
    listEffects: (unitId: string) => listEffects(db, unitId),
  };
}
