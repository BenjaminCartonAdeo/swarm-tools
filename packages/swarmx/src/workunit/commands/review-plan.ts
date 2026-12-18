import type { WorkUnit } from "../schema.js";
import { effectiveCompletionFiles, type ReviewDecision, type ReviewEffectSpec, type ReviewIntent } from "../store.js";
import type { ReviewVerdict } from "../store/types.js";
import { resolveReviewVerdict } from "../../tools/review/verdict.js";
import { EMPTY_DIFF_HASH, isDocOnlyPath } from "../../tools/review/diff.js";
import { canonicalJson, isRecord } from "./json.js";
import type { ReviewInput } from "./types.js";
import { parseFeedbackIssues } from "../review-feedback.js";

export class ReviewReceiptRequiredError extends Error {
  constructor(unitId: string) {
    super(`WorkUnit ${unitId} approval requires a verification receipt (unverifiable is limited to doc-only/empty work)`);
    this.name = "ReviewReceiptRequiredError";
  }
}

export class ReviewPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewPayloadError";
  }
}

/** Effect plan treats documentation/static-asset-only work as receipt-exempt. */
function docOnlyEvidence(unit: WorkUnit): boolean {
  if (unit.evidence_json === null) return false;
  const files = effectiveCompletionFiles(unit);
  // An empty file list is NOT vacuously doc-only: empty/empty-file work
  // requires an explicit verification receipt before approval.
  if (files.length === 0) return false;
  // An empty diff cannot be receipt-exempt either, even for doc-only paths.
  if (unit.review_diff_hash === EMPTY_DIFF_HASH) return false;
  return files.every((path) => isDocOnlyPath(path));
}


/** Builds the review intent, decision and deterministic effects for an IN_REVIEW unit. */
export function reviewEffectPlan(
  unit: WorkUnit,
  input: ReviewInput,
): { intent: ReviewIntent; decision: ReviewDecision; effects: ReviewEffectSpec[] } {
  const reviewer = unit.review_by ?? "";
  const reviewFence = unit.fence;
  // `resolveReviewVerdict` is the single source of truth: an explicit verdict
  // wins, a bare `unverifiable` requests changes, and approval is only approval.
  const verdict: ReviewVerdict = resolveReviewVerdict(input.status, input.verdict);
  const approval = verdict === "approved";
  if (approval && input.receipt === undefined && !docOnlyEvidence(unit)) {
    throw new ReviewReceiptRequiredError(unit.id);
  }
  if (input.receipt !== undefined && !isRecord(input.receipt)) throw new ReviewReceiptRequiredError(unit.id);
  const receiptJson = approval && input.receipt !== undefined ? canonicalJson(input.receipt) : null;
  const workerAgent = unit.worker_agent;
  if ((approval || verdict === "needs_changes") && (workerAgent === null || workerAgent.length === 0)) {
    throw new ReviewPayloadError(`WorkUnit ${unit.id} has no bound worker agent for the backend effect`);
  }
  const projectKey = input.projectPath;
  if ((approval || verdict === "needs_changes") && (typeof projectKey !== "string" || projectKey.length === 0)) {
    throw new ReviewPayloadError(`WorkUnit ${unit.id} review requires the project path for the backend effect`);
  }
  if (approval) {
    const summary = input.summary ?? input.completionArgs?.summary;
    if (typeof summary !== "string" || summary.trim().length === 0) {
      throw new ReviewPayloadError(`WorkUnit ${unit.id} approval requires a nonempty completion summary`);
    }
    const operationId = `op:${unit.id}:backend_complete`;
    return {
      intent: { verdict, reviewer, receiptJson, feedbackJson: null },
      decision: { kind: "approve", verdict },
      effects: [{
        effectId: `effect:${unit.id}:backend_complete`, kind: "backend_complete", mandatory: true, operationId,
        requestJson: canonicalJson({
          ...input.completionArgs, project_key: projectKey, bead_id: unit.cell_id, agent_name: workerAgent, summary,
        }),
        unitFence: reviewFence + 2,
      }],
    };
  }
  const feedbackJson = canonicalJson(input.feedback ?? null);
  if (verdict === "rejected") {
    return {
      intent: { verdict: "rejected", reviewer, receiptJson: null, feedbackJson },
      decision: { kind: "reject", verdict: "rejected", reason: input.reason ?? "rejected" },
      effects: [],
    };
  }
  // The backend refuses an empty needs_changes, but only once the effect runs:
  // the unit then sits in RETURNING on a failed_mandatory effect with no way
  // forward. Refuse before any write so the coordinator keeps a live submission.
  if (parseFeedbackIssues(input.feedback).length === 0) {
    throw new ReviewPayloadError(
      `WorkUnit ${unit.id} needs_changes requires at least one issue; use swarm_cancel_completion to withdraw a submission instead of an empty rejection`,
    );
  }
  return {
    intent: { verdict: "needs_changes", reviewer, receiptJson: null, feedbackJson },
    decision: { kind: "request_changes", verdict: "needs_changes", feedbackJson },
    effects: [{
      effectId: `effect:${unit.id}:backend_feedback`, kind: "backend_feedback", mandatory: true,
      operationId: `op:${unit.id}:backend_feedback`,
      requestJson: canonicalJson({
        project_key: projectKey, task_id: unit.cell_id, worker_id: workerAgent, status: "needs_changes",
        ...(input.feedback === undefined ? {} : {
          issues: typeof input.feedback === "string" ? input.feedback : JSON.stringify(input.feedback),
        }),
      }),
      unitFence: reviewFence + 1,
    }],
  };
}

export const reviewFenceOffset: Partial<Record<WorkUnit["state"], number>> = {
  IN_REVIEW: 0, APPROVED: 1, PUBLISHING: 2, DONE: 3, RETURNING: 1, CHANGES_REQUESTED: 2, REJECTED: 1,
};
