import { randomUUID } from "node:crypto";

import type { DatabaseAdapter } from "swarm-mail";
import type { WorkUnit, WorkUnitState } from "../schema.js";
import { AmendmentConflictError, FenceConflictError, ReviewIntentConflictError } from "./errors.js";
import { isRecord } from "./shared.js";
import { stringArray } from "../../start/mission-cells.js";
import type { CompletionAmendment, ReviewDecision, ReviewIntent, WorkUnitPatch } from "./types.js";
import { recordReplayedTransition, transitionWorkUnit } from "./transitions.js";
import { getWorkUnit } from "./unit.js";

function intentMatches(unit: WorkUnit, intent: ReviewIntent): boolean {
  return unit.review_verdict === intent.verdict && unit.review_by === intent.reviewer
    && unit.verification_receipt_json === intent.receiptJson && unit.review_feedback_json === intent.feedbackJson;
}

/**
 * Persists the single review intent without bumping the fence. The update is conditional on
 * IN_REVIEW at `reviewFence` with no prior verdict; a different concurrent intent is rejected.
 */
export async function recordReviewIntent(
  db: DatabaseAdapter,
  input: { unitId: string; reviewFence: number; intent: ReviewIntent },
): Promise<WorkUnit> {
  const { intent } = input;
  const result = await db.query(
    `UPDATE swarmx_work_units
     SET review_verdict = ?, verification_receipt_json = ?, review_feedback_json = ?, updated_at = ?
     WHERE id = ? AND state = 'IN_REVIEW' AND fence = ? AND review_by = ? AND review_verdict IS NULL RETURNING *`,
    [intent.verdict, intent.receiptJson, intent.feedbackJson, Date.now(), input.unitId, input.reviewFence, intent.reviewer],
  );
  const row: unknown = result.rows[0];
  if (isRecord(row)) return row as unknown as WorkUnit;
  const current = await getWorkUnit(db, input.unitId);
  if (current === null) throw new FenceConflictError(input.unitId, "IN_REVIEW", input.reviewFence);
  if (current.fence >= input.reviewFence && current.review_verdict !== null) {
    if (intentMatches(current, intent)) return current;
    throw new ReviewIntentConflictError(input.unitId);
  }
  throw new FenceConflictError(input.unitId, "IN_REVIEW", input.reviewFence);
}

const decisionTargets: Record<ReviewDecision["kind"], readonly WorkUnitState[]> = {
  approve: ["APPROVED", "PUBLISHING", "DONE"],
  request_changes: ["RETURNING", "CHANGES_REQUESTED"],
  reject: ["REJECTED"],
};

/** Applies the fenced review decision last; replay after the decision returns the current row. */
export async function applyReviewDecision(
  db: DatabaseAdapter,
  input: { unitId: string; reviewFence: number; decision: ReviewDecision },
): Promise<WorkUnit> {
  const { decision } = input;
  const states = decisionTargets[decision.kind];
  const patch: WorkUnitPatch = decision.kind === "approve"
    ? { kind: "approve", reviewVerdict: decision.verdict }
    : decision.kind === "request_changes"
      ? { kind: "request_changes", reviewVerdict: decision.verdict, reviewFeedbackJson: decision.feedbackJson }
      : { kind: "reject", reviewVerdict: decision.verdict, reason: decision.reason };
  try {
    return await transitionWorkUnit(db, {
      unitId: input.unitId, expectedState: "IN_REVIEW", unitFence: input.reviewFence, nextState: states[0] as WorkUnitState, patch,
    });
  } catch (error) {
    const current = await getWorkUnit(db, input.unitId);
    if (current !== null && current.fence > input.reviewFence && states.includes(current.state)
      && current.review_verdict === decision.verdict) {
      return current;
    }
    throw error;
  }
}

export function parseCompletionAmendment(json: string | null | undefined): CompletionAmendment | null {
  if (json === null || json === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null;
  // Missing filesTouched must still reject (the shared helper treats `undefined` as `[]`).
  const files = parsed.filesTouched === undefined ? null : stringArray(parsed.filesTouched);
  if (files === null || typeof parsed.reason !== "string" || typeof parsed.amendedAt !== "number"
    || typeof parsed.workerSessionId !== "string" || typeof parsed.workerAgentId !== "string") {
    return null;
  }
  return {
    version: 1, filesTouched: files, reason: parsed.reason, amendedAt: parsed.amendedAt,
    workerSessionId: parsed.workerSessionId, workerAgentId: parsed.workerAgentId,
  };
}

/** Valid amendment files first, otherwise the immutable submitted evidence files. */
export function effectiveCompletionFiles(unit: Pick<WorkUnit, "evidence_json" | "completion_amendment_json">): string[] {
  const amendment = parseCompletionAmendment(unit.completion_amendment_json);
  if (amendment !== null) return amendment.filesTouched;
  if (unit.evidence_json === null) return [];
  try {
    const evidence: unknown = JSON.parse(unit.evidence_json);
    return (isRecord(evidence) ? stringArray(evidence.filesTouched) : null) ?? [];
  } catch {
    return [];
  }
}

const sameFiles = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((file, index) => file === right[index]);

/**
 * SUBMITTED-only amendment by the bound worker at the exact fence. Evidence columns are never
 * rewritten. A miss is idempotent only for a same-worker/same-files/same-reason replay.
 */
export async function amendWorkUnitCompletion(
  db: DatabaseAdapter,
  input: { unitId: string; expectedFence: number; workerSessionId: string; workerAgentId: string; amendmentJson: string },
): Promise<WorkUnit> {
  const requested = parseCompletionAmendment(input.amendmentJson);
  if (requested === null || requested.workerSessionId !== input.workerSessionId
    || requested.workerAgentId !== input.workerAgentId) {
    throw new AmendmentConflictError(input.unitId);
  }
  const result = await db.query(
    `UPDATE swarmx_work_units SET completion_amendment_json = ?, fence = fence + 1, updated_at = ?
     WHERE id = ? AND state = 'SUBMITTED' AND fence = ? AND worker_session = ? AND worker_agent = ? RETURNING *`,
    [input.amendmentJson, Date.now(), input.unitId, input.expectedFence, input.workerSessionId, input.workerAgentId],
  );
  const row: unknown = result.rows[0];
  if (isRecord(row)) return row as unknown as WorkUnit;
  const current = await getWorkUnit(db, input.unitId);
  const saved = current === null ? null : parseCompletionAmendment(current.completion_amendment_json);
  if (current !== null && saved !== null && current.state === "SUBMITTED"
    && current.worker_session === input.workerSessionId && current.worker_agent === input.workerAgentId
    && saved.workerSessionId === input.workerSessionId && saved.reason === requested.reason
    && sameFiles(saved.filesTouched, requested.filesTouched)) {
    return current;
  }
  throw new AmendmentConflictError(input.unitId);
}

/** Default review window: an open review older than this is blocked as timed out. */
export const DEFAULT_REVIEW_DEADLINE_MS = 15 * 60 * 1000;

/**
 * Stamps the default deadline on an open review that has none.
 *
 * The deadline is what makes a review bounded: `expireReview` can only time
 * out a review that carries one, so every path opening a review calls this.
 */
export async function ensureReviewDeadline(db: DatabaseAdapter, unit: WorkUnit): Promise<WorkUnit> {
  if (unit.state !== "IN_REVIEW" || unit.review_deadline_at !== null) return unit;
  await db.query(
    "UPDATE swarmx_work_units SET review_deadline_at = ? WHERE id = ? AND state = 'IN_REVIEW' AND review_deadline_at IS NULL",
    [Date.now() + DEFAULT_REVIEW_DEADLINE_MS, unit.id],
  );
  return (await getWorkUnit(db, unit.id)) ?? unit;
}

/** Explicit, traced waiver of one review/dependency obstacle. Never an approval. */
export interface ReviewWaiverInput {
  missionPk: string;
  unitId?: string | null;
  cellId?: string | null;
  kind: string;
  reason: string;
  actor?: string | null;
}

export interface ReviewWaiver {
  waiver_id: string;
  mission_pk: string;
  unit_id: string | null;
  cell_id: string | null;
  kind: string;
  reason: string;
  actor: string | null;
  created_at: number;
  revoked_at: number | null;
}

/**
 * Records a waiver row in `swarmx_waivers`.
 *
 * A waiver documents why a bounded gate was crossed and who decided it; it is
 * never consulted as an automatic approval. A blank reason is refused so every
 * waiver stays traceable.
 */
export async function recordWaiver(db: DatabaseAdapter, input: ReviewWaiverInput): Promise<ReviewWaiver> {
  const reason = input.reason.trim();
  if (reason.length === 0) throw new Error("a waiver needs a non-blank reason");
  const waiver: ReviewWaiver = {
    waiver_id: `wv-${randomUUID()}`,
    mission_pk: input.missionPk,
    unit_id: input.unitId ?? null,
    cell_id: input.cellId ?? null,
    kind: input.kind,
    reason,
    actor: input.actor ?? null,
    created_at: Date.now(),
    revoked_at: null,
  };
  await db.query(
    `INSERT INTO swarmx_waivers (waiver_id, mission_pk, unit_id, cell_id, kind, reason, actor, created_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    [waiver.waiver_id, waiver.mission_pk, waiver.unit_id, waiver.cell_id, waiver.kind, waiver.reason, waiver.actor, waiver.created_at],
  );
  return waiver;
}

/** Active (non-revoked) waivers of one mission, optionally narrowed to a unit and/or kind. */
export async function activeWaivers(
  db: DatabaseAdapter,
  filter: { missionPk: string; unitId?: string; kind?: string },
): Promise<ReviewWaiver[]> {
  const clauses = ["mission_pk = ?", "revoked_at IS NULL"];
  const values: unknown[] = [filter.missionPk];
  if (filter.unitId !== undefined) {
    clauses.push("unit_id = ?");
    values.push(filter.unitId);
  }
  if (filter.kind !== undefined) {
    clauses.push("kind = ?");
    values.push(filter.kind);
  }
  const result = await db.query(
    `SELECT * FROM swarmx_waivers WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC`,
    values,
  );
  return result.rows as unknown as ReviewWaiver[];
}

/** Revokes a waiver by id; an already revoked or unknown id is a no-op. */
export async function revokeWaiver(db: DatabaseAdapter, waiverId: string): Promise<void> {
  await db.query("UPDATE swarmx_waivers SET revoked_at = ? WHERE waiver_id = ? AND revoked_at IS NULL", [Date.now(), waiverId]);
}

/**
 * IN_REVIEW -> REVIEW_BLOCKED.
 *
 * Used when the review cannot proceed (scope mismatch) or when the review
 * backend is unavailable. The block is reversible only by `resumeReview`, which
 * a reconcile/operator flow calls explicitly — never automatically.
 */
export async function blockReview(
  db: DatabaseAdapter,
  input: { unitId: string; expectedFence: number; reasonCode: "review_blocked" | "review_timeout" | "review_unavailable"; reason: string },
): Promise<WorkUnit> {
  try {
    return await transitionWorkUnit(db, {
      unitId: input.unitId,
      expectedState: "IN_REVIEW",
      unitFence: input.expectedFence,
      nextState: "REVIEW_BLOCKED",
      patch: { kind: "review_blocked", reasonCode: input.reasonCode, reason: input.reason },
    });
  } catch (error) {
    const current = await getWorkUnit(db, input.unitId);
    if (
      current !== null &&
      current.state === "REVIEW_BLOCKED" &&
      current.fence === input.expectedFence + 1 &&
      current.reason === input.reason &&
      current.reason_code === input.reasonCode
    ) {
      await recordReplayedTransition(db, {
        unit: current,
        from: "IN_REVIEW",
        patch: { kind: "review_blocked", reasonCode: input.reasonCode, reason: input.reason },
      });
      return current;
    }
    throw error;
  }
}

/** REVIEW_BLOCKED -> IN_REVIEW with a fresh deadline. The only reversal path. */
export async function resumeReview(
  db: DatabaseAdapter,
  input: { unitId: string; expectedFence: number; deadlineAt?: number },
): Promise<WorkUnit> {
  const deadlineAt = input.deadlineAt ?? Date.now() + DEFAULT_REVIEW_DEADLINE_MS;
  try {
    return await transitionWorkUnit(db, {
      unitId: input.unitId,
      expectedState: "REVIEW_BLOCKED",
      unitFence: input.expectedFence,
      nextState: "IN_REVIEW",
      patch: { kind: "review_resume", deadlineAt },
    });
  } catch (error) {
    const current = await getWorkUnit(db, input.unitId);
    if (
      current !== null &&
      current.state === "IN_REVIEW" &&
      current.fence === input.expectedFence + 1 &&
      current.review_deadline_at === deadlineAt
    ) {
      return current;
    }
    throw error;
  }
}

/** How a completion reached the work unit; persisted for audits. */
export type CompletionSource = "worker" | "broker" | "review" | "legacy";

/**
 * Persists the completion provenance on a unit.
 *
 * First writer wins: a replay or a later review phase never rewrites how the
 * completion was originally produced.
 */
export async function recordCompletionSource(
  db: DatabaseAdapter,
  unitId: string,
  source: CompletionSource,
): Promise<void> {
  await db.query(
    "UPDATE swarmx_work_units SET completion_source = ? WHERE id = ? AND completion_source IS NULL",
    [source, unitId],
  );
}

/**
 * Blocks an open review whose deadline elapsed as REVIEW_TIMEOUT.
 *
 * Returns `null` while the review is still inside its window (or is not open):
 * callers can safely run this on every reconcile tick.
 */
export async function expireReview(
  db: DatabaseAdapter,
  input: { unitId: string; now?: number },
): Promise<WorkUnit | null> {
  const unit = await getWorkUnit(db, input.unitId);
  if (unit === null || unit.state !== "IN_REVIEW" || unit.review_deadline_at === null) return null;
  const now = input.now ?? Date.now();
  if (now < unit.review_deadline_at) return null;
  return blockReview(db, {
    unitId: unit.id,
    expectedFence: unit.fence,
    reasonCode: "review_timeout",
    reason: `review deadline exceeded (${new Date(unit.review_deadline_at).toISOString()})`,
  });
}
