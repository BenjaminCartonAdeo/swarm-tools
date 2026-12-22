import type { DatabaseAdapter } from "swarm-mail";
import type { SwarmxEventActor, SwarmxReasonCode } from "../../session-events.js";
import {
  LEGAL_WORK_UNIT_TRANSITIONS,
  type TransitionFence,
  type WorkUnit,
  type WorkUnitState,
} from "../schema.js";
import { FenceConflictError, IllegalTransitionError, InvalidPatchError } from "./errors.js";
import { isRecord } from "./shared.js";
import type { PatchKind, WorkUnitPatch } from "./types.js";

type LegalTransitions = typeof LEGAL_WORK_UNIT_TRANSITIONS;
export type LegalTransitionKey = {
  [From in keyof LegalTransitions]: `${From & string}->${LegalTransitions[From][number] & string}`;
}[keyof LegalTransitions];

const transitionPatchKinds: { readonly [K in LegalTransitionKey]: PatchKind } = {
  "RESERVED->BOUND": "bind",
  "BOUND->SUBMITTED": "submit",
  "SUBMITTED->IN_REVIEW": "begin_review",
  "IN_REVIEW->APPROVED": "approve",
  "IN_REVIEW->RETURNING": "request_changes",
  "IN_REVIEW->REJECTED": "reject",
  "IN_REVIEW->REVIEW_BLOCKED": "review_blocked",
  "REVIEW_BLOCKED->IN_REVIEW": "review_resume",
  "APPROVED->PUBLISHING": "start_publish",
  "PUBLISHING->DONE": "finalize",
  "RETURNING->CHANGES_REQUESTED": "finalize_return",
  "RESERVED->FAILED": "dispatch_failed",
  "BOUND->FAILED": "fail",
  "PUBLISHING->FAILED": "fail",
  "RETURNING->FAILED": "fail",
  "RESERVED->CANCELLED": "cancel",
  "BOUND->CANCELLED": "cancel",
  "SUBMITTED->CANCELLED": "cancel",
  "IN_REVIEW->CANCELLED": "cancel",
  "REVIEW_BLOCKED->CANCELLED": "cancel",
  "APPROVED->CANCELLED": "cancel",
  "RESERVED->ABANDONED": "abandon",
  "BOUND->ABANDONED": "abandon",
  "SUBMITTED->ABANDONED": "abandon",
  "IN_REVIEW->ABANDONED": "abandon",
  "REVIEW_BLOCKED->ABANDONED": "abandon",
  "APPROVED->ABANDONED": "abandon",
  "RESERVED->REVOKED": "revoke",
  "BOUND->REVOKED": "revoke",
  "SUBMITTED->REVOKED": "revoke",
};

/**
 * Closed reason code for every legal WorkUnit transition (plan §3.6).
 *
 * The mapping is total over {@link LEGAL_WORK_UNIT_TRANSITIONS}, so a new legal
 * transition cannot be added without choosing its code.
 */
export const transitionReasonCodes: { readonly [K in LegalTransitionKey]: SwarmxReasonCode } = {
  "RESERVED->BOUND": "worker_bound",
  "BOUND->SUBMITTED": "worker_submitted",
  "SUBMITTED->IN_REVIEW": "review_started",
  "IN_REVIEW->APPROVED": "review_approved",
  "IN_REVIEW->RETURNING": "review_changes_requested",
  "IN_REVIEW->REJECTED": "review_rejected",
  "IN_REVIEW->REVIEW_BLOCKED": "review_blocked",
  "REVIEW_BLOCKED->IN_REVIEW": "review_resumed",
  "APPROVED->PUBLISHING": "publish_started",
  "PUBLISHING->DONE": "publish_finalized",
  "RETURNING->CHANGES_REQUESTED": "return_finalized",
  "RESERVED->FAILED": "dispatch_failed",
  "BOUND->FAILED": "worker_failed",
  "PUBLISHING->FAILED": "publish_failed",
  "RETURNING->FAILED": "return_failed",
  "RESERVED->CANCELLED": "unit_cancelled",
  "BOUND->CANCELLED": "unit_cancelled",
  "SUBMITTED->CANCELLED": "unit_cancelled",
  "IN_REVIEW->CANCELLED": "unit_cancelled",
  "REVIEW_BLOCKED->CANCELLED": "unit_cancelled",
  "APPROVED->CANCELLED": "unit_cancelled",
  "RESERVED->ABANDONED": "unit_abandoned",
  "BOUND->ABANDONED": "unit_abandoned",
  "SUBMITTED->ABANDONED": "unit_abandoned",
  "IN_REVIEW->ABANDONED": "unit_abandoned",
  "REVIEW_BLOCKED->ABANDONED": "unit_abandoned",
  "APPROVED->ABANDONED": "unit_abandoned",
  "RESERVED->REVOKED": "unit_revoked",
  "BOUND->REVOKED": "unit_revoked",
  "SUBMITTED->REVOKED": "unit_revoked",
};

/** Role behind a transition, derived from the patch that carried it. */
function transitionActor(patch: WorkUnitPatch): SwarmxEventActor {
  switch (patch.kind) {
    case "bind":
    case "submit":
      return "worker";
    case "begin_review":
    case "approve":
    case "request_changes":
    case "reject":
    case "review_blocked":
    case "review_resume":
      return "reviewer";
    case "revoke":
      return "operator";
    case "cancel":
    case "abandon":
      return "coordinator";
    case "start_publish":
    case "finalize":
    case "finalize_return":
    case "dispatch_failed":
    case "fail":
      return "system";
  }
}

/** Bounded ledger payload: the states, the fence, the patch kind and its free text. */
function transitionPayload(
  patch: WorkUnitPatch,
  unit: WorkUnit,
  from: WorkUnitState,
  to: WorkUnitState,
): string {
  const payload: Record<string, unknown> = { from, to, fence: unit.fence, patch: patch.kind };
  if ("reason" in patch && patch.reason !== undefined) payload.reason = patch.reason;
  if (patch.kind === "dispatch_failed" || patch.kind === "fail") payload.error = patch.errorJson;
  if (unit.worker_session !== null) payload.worker_session = unit.worker_session;
  if (unit.review_by !== null) payload.review_by = unit.review_by;
  return JSON.stringify(payload);
}

/**
 * Appends the single ledger event of a committed transition.
 *
 * `event_id` is derived from the unit and its post-transition fence, which is
 * unique per transition, so a replay after a partial failure cannot duplicate.
 */
async function appendTransitionEvent(
  db: DatabaseAdapter,
  input: {
    unit: WorkUnit;
    patch: WorkUnitPatch;
    from: WorkUnitState;
    to: WorkUnitState;
    code: SwarmxReasonCode;
    at: number;
  },
): Promise<void> {
  const { unit } = input;
  await db.query(
    `INSERT INTO swarmx_events
       (event_id, mission_pk, unit_id, cell_id, type, code, actor, payload_json, at, correlation_id)
     VALUES (?, ?, ?, ?, 'work_unit_transition', ?, ?, ?, ?, ?)
     ON CONFLICT(event_id) DO NOTHING`,
    [
      `wu:${unit.id}:${unit.fence}`,
      unit.mission_pk,
      unit.id,
      unit.cell_id,
      input.code,
      transitionActor(input.patch),
      transitionPayload(input.patch, unit, input.from, input.to),
      input.at,
      unit.call_id,
    ],
  );
}

export interface TransitionInput extends TransitionFence {
  nextState: WorkUnitState;
  patch?: WorkUnitPatch;
  /** Extra WHERE condition of the fenced update, e.g. `worker_agent = ?`. */
  guard?: { sql: string; params: readonly unknown[] };
  /** Extra SET assignments of the fenced update, e.g. lease bookkeeping. */
  assignments?: { sql: readonly string[]; values: readonly unknown[] };
}

function patchAssignments(patch: WorkUnitPatch): { sql: string[]; values: unknown[] } {
  switch (patch.kind) {
    case "bind":
      return { sql: ["worker_session = ?", "worker_agent = ?"], values: [patch.workerSession, patch.workerAgent] };
    case "submit":
      return {
        sql: ["evidence_hash = ?", "diff_hash = ?", "evidence_json = ?"],
        values: [patch.evidenceHash, patch.diffHash, patch.evidenceJson],
      };
    case "begin_review":
      return { sql: ["review_by = ?", "review_diff_hash = ?"], values: [patch.reviewBy, patch.reviewDiffHash ?? null] };
    case "approve":
      return { sql: ["review_verdict = ?"], values: [patch.reviewVerdict] };
    case "review_blocked":
      return { sql: ["reason = ?", "review_deadline_at = NULL"], values: [patch.reason] };
    case "review_resume":
      return { sql: ["reason = NULL", "review_deadline_at = ?"], values: [patch.deadlineAt] };
    case "request_changes":
      return {
        sql: ["review_verdict = ?", "review_feedback_json = ?", "worker_session = NULL"],
        values: [patch.reviewVerdict, patch.reviewFeedbackJson],
      };
    case "reject":
      return { sql: ["review_verdict = ?", "reason = ?"], values: [patch.reviewVerdict, patch.reason] };
    case "dispatch_failed":
      return { sql: ["error_json = ?"], values: [patch.errorJson] };
    case "fail":
      return {
        sql: ["error_json = ?", ...(patch.reason === undefined ? [] : ["reason = ?"])],
        values: [patch.errorJson, ...(patch.reason === undefined ? [] : [patch.reason])],
      };
    case "cancel":
    case "abandon":
    case "revoke":
      return { sql: ["reason = ?"], values: [patch.reason] };
    case "start_publish":
    case "finalize":
    case "finalize_return":
      return { sql: [], values: [] };
  }
}

export async function transitionWorkUnit(
  db: DatabaseAdapter,
  input: TransitionInput,
): Promise<WorkUnit> {
  const { unitId, expectedState, unitFence, nextState, patch } = input;
  if (!(LEGAL_WORK_UNIT_TRANSITIONS[expectedState] as readonly WorkUnitState[]).includes(nextState)) {
    throw new IllegalTransitionError(expectedState, nextState);
  }

  const key = `${expectedState}->${nextState}` as LegalTransitionKey;
  const expectedPatchKind = transitionPatchKinds[key];
  if (patch === undefined || patch.kind !== expectedPatchKind) {
    throw new InvalidPatchError(expectedState, nextState, expectedPatchKind, patch?.kind);
  }

  const reasonCode = patch.kind === "review_blocked" ? patch.reasonCode : transitionReasonCodes[key];
  const assignment = patchAssignments(patch);
  const at = Date.now();
  const guardSql = input.guard === undefined ? "" : ` AND ${input.guard.sql}`;
  const guardParams = input.guard?.params ?? [];
  const extraSql = input.assignments?.sql ?? [];
  const extraValues = input.assignments?.values ?? [];
  const setClause = ["state = ?", "fence = fence + 1", "updated_at = ?", "reason_code = ?", ...assignment.sql, ...extraSql].join(", ");
  const result = await db.query(
    `UPDATE swarmx_work_units SET ${setClause} WHERE id = ? AND state = ? AND fence = ?${guardSql} RETURNING *`,
    [nextState, at, reasonCode, ...assignment.values, ...extraValues, unitId, expectedState, unitFence, ...guardParams],
  );
  const row: unknown = result.rows[0];
  if (!isRecord(row)) {
    throw new FenceConflictError(unitId, expectedState, unitFence);
  }
  const unit = row as unknown as WorkUnit;
  await appendTransitionEvent(db, { unit, patch, from: expectedState, to: nextState, code: reasonCode, at });
  return unit;
}

/**
 * Re-appends the ledger event of a transition a replay branch recognized.
 *
 * A replay returns the row the original call already wrote, but a crash between
 * the UPDATE and the event INSERT leaves that event missing; `event_id` is
 * derived from the post-transition fence and the insert is `ON CONFLICT DO
 * NOTHING`, so this repairs the ledger without ever duplicating it. Callers only
 * pass a row exactly in the target state (`fence === expectedFence + 1`): a
 * later transition cannot be reconstructed from one patch.
 */
export async function recordReplayedTransition(
  db: DatabaseAdapter,
  input: { unit: WorkUnit; from: WorkUnitState; patch: WorkUnitPatch },
): Promise<void> {
  const key = `${input.from}->${input.unit.state}` as LegalTransitionKey;
  const code = input.patch.kind === "review_blocked" ? input.patch.reasonCode : transitionReasonCodes[key];
  await appendTransitionEvent(db, {
    unit: input.unit,
    patch: input.patch,
    from: input.from,
    to: input.unit.state,
    code,
    at: input.unit.updated_at,
  });
}
