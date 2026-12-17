import type { DatabaseAdapter } from "swarm-mail";
import type { WorkUnit, WorkUnitState } from "../schema.js";
import { AmendmentConflictError, FenceConflictError, ReviewIntentConflictError } from "./errors.js";
import { isRecord } from "./shared.js";
import { stringArray } from "../../start/mission-cells.js";
import type { CompletionAmendment, ReviewDecision, ReviewIntent, WorkUnitPatch } from "./types.js";
import { transitionWorkUnit } from "./transitions.js";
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
