import type { DatabaseAdapter } from "swarm-mail";
import {
  activeWaivers,
  ensureReviewDeadline,
  expireReview,
  finalizePublish,
  finalizeReturn,
  finishMissionClose,
  FenceConflictError,
  getWorkUnit,
  MissionFenceConflictError,
  MissionNotDrainedError,
  resumeReview,
  startPublishing,
} from "../store.js";
import { getMissionByPk } from "../store/mission.js";
import { reapExpiredLeases } from "../store/unit.js";
import { orphanUnitEffects } from "../effects/runner.js";
import {
  cellProjectionStateFromUnit,
  listMissionCellProjection,
  projectMissionCellProjection,
} from "../projection/cells.js";
import { listUnits } from "../mission.js";
import { nextActionsForUnit } from "../next-actions.js";
import { listEffects } from "../effects/drain.js";
import { classifyFailure } from "../failure-class.js";
import { releaseOrphanedProjectLocks } from "../locks.js";
import {
  TERMINAL_CELL_PROJECTION_STATES,
  type Mission,
  type WorkUnit,
  type WorkUnitEffect,
} from "../schema.js";
import type {
  MissionActor,
  ReconcileEffectReport,
  ReconcileLeaseReport,
  ReconcileMissionReport,
  ReconcileMode,
  ReconcileOutcome,
  ReconcileProjectionDrift,
  ReconcileProjectionReport,
  ReconcileReport,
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
  reconcileMission(
    actor: MissionActor,
    input: { missionPk: string; cellId?: string; maxAttempts?: number; mode?: ReconcileMode },
  ): Promise<ReconcileReport>;
  listEffects(unitId: string): Promise<WorkUnitEffect[]>;
}

interface ReconcilerDeps {
  db: DatabaseAdapter;
  drain: (unitId: string) => Promise<void>;
  ownedMission: (actor: MissionActor, missionPk: string) => Promise<Mission>;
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

/** Bounded retries for a step that hits a fence conflict or SQLite busy. */
const CONFLICT_RETRY_LIMIT = 3;

function isRetryableConflict(error: unknown): boolean {
  if (error instanceof FenceConflictError) return true;
  const text =
    error instanceof Error ? `${error.name} ${error.message} ${String(Reflect.get(error, "code") ?? "")}` : String(error);
  return /SQLITE_BUSY|database is locked/i.test(text);
}

/** Retries a conflict step a bounded number of times with linear backoff. */
async function withConflictRetry<T>(step: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < CONFLICT_RETRY_LIMIT; attempt += 1) {
    try {
      return await step();
    } catch (error) {
      if (!isRetryableConflict(error)) throw error;
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
  throw last;
}

/** True when stored error text is an `environment_blocked` failure (never revived). */
function isEnvironmentBlockedError(raw: string | null): boolean {
  if (raw === null || raw.trim().length === 0) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const declared = Reflect.get(parsed, "failure_class");
      if (declared === "environment_blocked") return true;
      if (typeof declared === "string" && declared.length > 0) return false;
    }
  } catch {
    // swarmx: intentional-swallow raw error text falls through to the shared classifier
  }
  return classifyFailure(raw) === "environment_blocked";
}

function compareUnitRecency(left: WorkUnit, right: WorkUnit): number {
  return left.updated_at === right.updated_at ? left.id.localeCompare(right.id) : left.updated_at - right.updated_at;
}

function isTerminalProjection(state: string): boolean {
  return (TERMINAL_CELL_PROJECTION_STATES as readonly string[]).includes(state);
}

/** Structural cells (epic, consolidation) are owned by the mission lifecycle, never projected. */
async function structuralCells(db: DatabaseAdapter, missionPk: string): Promise<Set<string>> {
  const structural = new Set<string>();
  const result = await db.query("SELECT epic_id, consolidation_json FROM swarmx_missions WHERE id = ?", [missionPk]);
  const row: unknown = result.rows[0];
  if (typeof row !== "object" || row === null) return structural;
  const epicId = Reflect.get(row, "epic_id");
  if (typeof epicId === "string" && epicId.length > 0) structural.add(epicId);
  const consolidationJson = Reflect.get(row, "consolidation_json");
  if (typeof consolidationJson === "string") {
    try {
      const parsed: unknown = JSON.parse(consolidationJson);
      const cellId = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "cellID") : undefined;
      if (typeof cellId === "string" && cellId.length > 0) structural.add(cellId);
    } catch {
      // swarmx: intentional-swallow malformed stored state
    }
  }
  return structural;
}

/** Cell ids the mission owns, read from its own database only (never Hive). */
async function ownedCellIds(db: DatabaseAdapter, missionPk: string): Promise<Set<string>> {
  const ids = new Set<string>();
  const sources = [
    "SELECT cell_id FROM swarmx_cell_specs WHERE mission_pk = ?",
    "SELECT cell_id FROM swarmx_legacy_assignments WHERE mission_pk = ? AND cell_id IS NOT NULL",
    "SELECT DISTINCT cell_id FROM swarmx_work_units WHERE mission_pk = ? AND cell_id IS NOT NULL",
  ];
  for (const sql of sources) {
    const result = await db.query(sql, [missionPk]);
    for (const row of result.rows) {
      if (typeof row !== "object" || row === null) continue;
      const cellId = Reflect.get(row, "cell_id");
      if (typeof cellId === "string" && cellId.length > 0) ids.add(cellId);
    }
  }
  return ids;
}

interface ExpectedProjection {
  state: string;
  reasonCode: string | null;
}

/** What `swarmx_cell_projection` should hold for this mission right now. */
async function expectedProjection(
  db: DatabaseAdapter,
  missionPk: string,
  closing: boolean,
): Promise<Map<string, ExpectedProjection>> {
  const unitsResult = await db.query(
    "SELECT * FROM swarmx_work_units WHERE mission_pk = ? ORDER BY updated_at, id",
    [missionPk],
  );
  const latestByCell = new Map<string, WorkUnit>();
  for (const row of unitsResult.rows) {
    if (typeof row !== "object" || row === null) continue;
    const unit = row as unknown as WorkUnit;
    if (unit.cell_id === null) continue;
    const previous = latestByCell.get(unit.cell_id);
    if (previous === undefined || compareUnitRecency(previous, unit) < 0) latestByCell.set(unit.cell_id, unit);
  }
  const structural = await structuralCells(db, missionPk);
  const expected = new Map<string, ExpectedProjection>();
  for (const cellId of await ownedCellIds(db, missionPk)) {
    if (structural.has(cellId)) continue;
    const latest = latestByCell.get(cellId);
    const derived = latest === undefined ? "not_started" : cellProjectionStateFromUnit(latest.state);
    const state = closing && !isTerminalProjection(derived) ? "cancelled" : derived;
    expected.set(cellId, {
      state,
      reasonCode: state === "cancelled" && derived !== "cancelled" ? "mission_closed" : null,
    });
  }
  return expected;
}

/** Divergence between the stored projection and a fresh projection of the units. */
async function projectionDrift(
  db: DatabaseAdapter,
  missionPk: string,
  closing: boolean,
): Promise<ReconcileProjectionDrift[]> {
  const expected = await expectedProjection(db, missionPk, closing);
  const stored = new Map((await listMissionCellProjection(db, missionPk)).map((row) => [row.cell_id, row]));
  const drift: ReconcileProjectionDrift[] = [];
  for (const [cellId, want] of expected) {
    const have = stored.get(cellId);
    if (have === undefined) {
      drift.push({ cellId, kind: "missing", stored: null, expected: { state: want.state, reasonCode: want.reasonCode } });
      continue;
    }
    const observed = { state: have.state, reasonCode: have.reason_code ?? null };
    if (have.state !== want.state) {
      drift.push({ cellId, kind: "state_mismatch", stored: observed, expected: { state: want.state, reasonCode: want.reasonCode } });
    } else if ((have.reason_code ?? null) !== want.reasonCode) {
      drift.push({ cellId, kind: "reason_mismatch", stored: observed, expected: { state: want.state, reasonCode: want.reasonCode } });
    }
  }
  for (const row of stored.values()) {
    if (!expected.has(row.cell_id)) {
      drift.push({
        cellId: row.cell_id,
        kind: "orphan",
        stored: { state: row.state, reasonCode: row.reason_code ?? null },
        expected: null,
      });
    }
  }
  return drift.sort((left, right) => left.cellId.localeCompare(right.cellId));
}

/** Rewrites the projection from the units: drops foreign rows then re-projects every owned cell. */
async function repairProjection(
  db: DatabaseAdapter,
  missionPk: string,
  closing: boolean,
  now: number,
): Promise<void> {
  const expected = await expectedProjection(db, missionPk, closing);
  for (const row of await listMissionCellProjection(db, missionPk)) {
    if (expected.has(row.cell_id)) continue;
    await db.query("DELETE FROM swarmx_cell_projection WHERE mission_pk = ? AND cell_id = ?", [missionPk, row.cell_id]);
  }
  await projectMissionCellProjection(db, missionPk, { now, closing });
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
    // An environment_blocked effect is never revived: retrying waits for the prerequisite.
    const environmentBlocked = before.some(
      (effect) => effect.state !== "succeeded" && isEnvironmentBlockedError(effect.error_json),
    );
    const capped =
      environmentBlocked || before.some((effect) => effect.state !== "succeeded" && Number(effect.attempt) >= maxAttempts);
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
  async function settleStuckUnits(
    mission: Mission,
    input: { cellId?: string; maxAttempts?: number },
  ): Promise<ReconcileUnitReport[]> {
    const maxAttempts = input.maxAttempts ?? DEFAULT_RECONCILE_MAX_ATTEMPTS;
    const units = (await listUnits(db, mission.id)).filter((unit) =>
      (unit.state === "PUBLISHING" || unit.state === "RETURNING" || unit.state === "APPROVED") &&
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
      // An APPROVED unit has effects planned but no publish in flight: promote it so the
      // settle below can drain them instead of reporting a no-op forever.
      let currentUnit = unit;
      if (currentUnit.state === "APPROVED") {
        currentUnit = await startPublishing(db, { unitId: currentUnit.id, unitFence: Number(currentUnit.fence) });
        if (currentUnit.state !== "PUBLISHING") continue;
      }
      const settled = await withConflictRetry(() => settleEffects(unit.id, { maxAttempts, waitForPeers: true }));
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
        nextActions: nextActionsForUnit(
          {
            id: unit.id,
            state: stateAfter,
            cell_id: unit.cell_id,
            attempt_no: Number(unit.attempt_no),
            error_json: settled.unit.error_json,
          },
          effects,
        ),
      });
    }
    return reports;
  }

  /**
   * Reports FAILED units whose failure is `environment_blocked`: they stay
   * FAILED (never revived, never retried) and surface a human next action.
   */
  async function environmentBlockedFailures(
    mission: Mission,
    input: { cellId?: string },
  ): Promise<ReconcileUnitReport[]> {
    const reports: ReconcileUnitReport[] = [];
    for (const unit of await listUnits(db, mission.id)) {
      if (unit.state !== "FAILED") continue;
      if (input.cellId !== undefined && unit.cell_id !== input.cellId) continue;
      if (!isEnvironmentBlockedError(unit.error_json)) continue;
      const effects = await listEffects(db, unit.id);
      reports.push({
        unitId: unit.id,
        cellId: unit.cell_id,
        stateBefore: "FAILED",
        stateAfter: "FAILED",
        effects: effects.map((effect) => ({
          kind: effect.kind,
          state: effect.state,
          attempt: Number(effect.attempt),
          ...(effect.error_json === null ? {} : { error: effectError(effect) }),
        })),
        outcome: "needs_human",
        nextActions: nextActionsForUnit(
          {
            id: unit.id,
            state: "FAILED",
            cell_id: unit.cell_id,
            attempt_no: Number(unit.attempt_no),
            error_json: unit.error_json,
            reason_code: unit.reason_code,
          },
          effects,
        ),
      });
    }
    return reports;
  }

  /**
   * Bounds every open review and reverses blocked ones that carry a waiver.
   *
   * An IN_REVIEW unit gets a deadline if it has none and is blocked as
   * REVIEW_TIMEOUT once it elapses. A REVIEW_BLOCKED unit is resumed only in
   * repair mode and only when an active waiver traces the decision: the waiver
   * documents why the block is lifted and is never an approval.
   */
  async function boundReviews(
    missionPk: string,
    input: { cellId?: string; mode: ReconcileMode },
    now: number,
  ): Promise<ReconcileUnitReport[]> {
    const reports: ReconcileUnitReport[] = [];
    for (const unit of await listUnits(db, missionPk)) {
      if (input.cellId !== undefined && unit.cell_id !== input.cellId) continue;
      if (unit.state === "IN_REVIEW") {
        const bounded = await withConflictRetry(() => ensureReviewDeadline(db, unit));
        const timedOut = await withConflictRetry(() => expireReview(db, { unitId: bounded.id, now }));
        if (timedOut !== null) {
          reports.push({
            unitId: unit.id,
            cellId: unit.cell_id,
            stateBefore: "IN_REVIEW",
            stateAfter: timedOut.state,
            effects: [],
            outcome: "retry_later",
            nextActions: nextActionsForUnit(timedOut, []),
          });
        }
        continue;
      }
      if (unit.state !== "REVIEW_BLOCKED" || input.mode !== "repair") continue;
      const waived = (await activeWaivers(db, { missionPk, unitId: unit.id })).some(
        (waiver) => waiver.kind === (unit.reason_code ?? "review_blocked") || waiver.kind === "review_blocked",
      );
      if (!waived) continue;
      const resumed = await withConflictRetry(() => resumeReview(db, { unitId: unit.id, expectedFence: unit.fence }));
      reports.push({
        unitId: unit.id,
        cellId: unit.cell_id,
        stateBefore: "REVIEW_BLOCKED",
        stateAfter: resumed.state,
        effects: [],
        outcome: "retry_later",
        nextActions: nextActionsForUnit(resumed, []),
      });
    }
    return reports;
  }

  async function reconcile(
    actor: MissionActor,
    input: { missionPk: string; cellId?: string; maxAttempts?: number },
  ): Promise<ReconcileUnitReport[]> {
    const mission = await ownedMission(actor, input.missionPk);
    const settled = await settleStuckUnits(mission, input);
    // FAILED(environment_blocked) units stay FAILED and are never offered a retry.
    return [...settled, ...(await environmentBlockedFailures(mission, { cellId: input.cellId }))];
  }

  /**
   * Mission-level reconcile (plan §3.2, idempotent):
   * 1. expires overdue leases to `FAILED(lease_expired)` and orphans their effects;
   * 2. replays a blocked `CLOSING` mission through the close drain/barrier;
   * 3. bounds reviews: stamps deadlines, times out elapsed ones and reverses a
   *    blocked review only when an active waiver traces the decision;
   * 4. settles PUBLISHING/RETURNING units;
   * 5. reports projection drift, and repairs it when `mode=repair`.
   */
  async function reconcileMission(
    actor: MissionActor,
    input: { missionPk: string; cellId?: string; maxAttempts?: number; mode?: ReconcileMode },
  ): Promise<ReconcileReport> {
    const owned = await ownedMission(actor, input.missionPk);
    // Report is the safe default: repair drops foreign projection rows before
    // re-projecting, so a destructive pass must be requested explicitly.
    const mode: ReconcileMode = input.mode ?? "report";
    const now = Date.now();
    const leases = await withConflictRetry(() => reapExpiredLeases(db, { missionPk: owned.id }));
    for (const lease of leases) {
      try {
        await withConflictRetry(() => orphanUnitEffects(db, lease.unitId, "lease_expired"));
      } catch {
        // swarmx: intentional-swallow an effect table that cannot be reached; the unit is already FAILED
      }
    }
    const before = (await getMissionByPk(db, owned.id)) ?? owned;
    // Release project gates whose owner session is dead; an abandoned mission
    // releases every build/cleanup gate so no orphan lock survives it.
    const abandoned = before.close_intent === "abandon" || before.state === "ABANDONED";
    try {
      await releaseOrphanedProjectLocks(db, { project: owned.project, force: abandoned });
    } catch {
      // swarmx: intentional-swallow gate release is best-effort; reconcile must still report
    }
    const missionReport: ReconcileMissionReport = {
      missionId: before.mission_id,
      stateBefore: before.state,
      stateAfter: before.state,
      replayed: false,
      blocked: false,
    };
    if (before.state === "CLOSING") {
      missionReport.replayed = true;
      try {
        const finished = await withConflictRetry(() =>
          finishMissionClose(db, {
            missionPk: before.id,
            expectedFence: Number(before.fence),
            ownerSessionId: actor.sessionId,
            now,
            drainEffects: drain,
          }),
        );
        missionReport.stateAfter = finished.state;
        if (finished.state === "ABANDONED") {
          await releaseOrphanedProjectLocks(db, { project: owned.project, force: true }).catch(() => []);
        }
      } catch (error) {
        if (error instanceof MissionNotDrainedError) {
          missionReport.blocked = true;
          missionReport.reason = "not_drained";
        } else if (error instanceof MissionFenceConflictError) {
          missionReport.blocked = true;
          missionReport.reason = "fence_conflict";
        } else {
          throw error;
        }
      }
    }
    const reviews = await boundReviews(before.id, { cellId: input.cellId, mode }, now);
    const units = [
      ...reviews,
      ...(await settleStuckUnits(before, input)),
      ...(await environmentBlockedFailures(before, { cellId: input.cellId })),
    ];
    const after = (await getMissionByPk(db, owned.id)) ?? before;
    const closing = after.state === "CLOSING";
    let drift = await projectionDrift(db, owned.id, closing);
    let repaired = false;
    if (mode === "repair" && drift.length > 0) {
      await repairProjection(db, owned.id, closing, now);
      drift = await projectionDrift(db, owned.id, closing);
      repaired = true;
    }
    const projection: ReconcileProjectionReport = { mode, drift, repaired };
    const leaseReports: ReconcileLeaseReport[] = leases.map(({ unitId, cellId, stateBefore, fence, }) => ({
      unitId,
      cellId,
      stateBefore,
      fence,
    }));
    return { units, leases: leaseReports, mission: missionReport, projection };
  }

  return {
    settleEffects,
    reconcile,
    reconcileMission,
    listEffects: (unitId: string) => listEffects(db, unitId),
  };
}
