import type { WorkUnit } from "../schema.js";
import { effectiveCompletionFiles, type ReviewDecision, type ReviewEffectSpec, type ReviewIntent } from "../store.js";
import type { ReviewVerdict } from "../store/types.js";
import { canonicalJson, isRecord } from "./json.js";
import type { ReviewInput } from "./types.js";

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

/** Paths that are documentation or static assets (mirrors the catalog's review exception). */
function isDocOnlyPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized.toLowerCase().endsWith(".md")) return true;
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  return segments.includes("assets") || segments.includes("docs");
}

function docOnlyEvidence(unit: WorkUnit): boolean {
  if (unit.evidence_json === null) return false;
  return effectiveCompletionFiles(unit).every((path) => isDocOnlyPath(path));
}

/** Builds the review intent, decision and deterministic effects for an IN_REVIEW unit. */
export function reviewEffectPlan(
  unit: WorkUnit,
  input: ReviewInput,
): { intent: ReviewIntent; decision: ReviewDecision; effects: ReviewEffectSpec[] } {
  const reviewer = unit.review_by ?? "";
  const reviewFence = unit.fence;
  // An explicit verdict wins; without one, keep the legacy status mapping so
  // command callers written before the split keep working.
  const verdict: ReviewVerdict = input.verdict ?? (
    input.status === "approved" || input.status === "unverifiable"
      ? "approved"
      : input.status === "rejected" ? "rejected" : "needs_changes"
  );
  const approval = verdict === "approved";
  if (approval && input.receipt === undefined && !(input.status === "unverifiable" && docOnlyEvidence(unit))) {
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
    // The recorded review verdict keeps `unverifiable` when approval was based
    // on absent verification (doc-only/empty work); otherwise it is the verdict.
    const recordedVerdict = input.status === "unverifiable" ? "unverifiable" : verdict;
    return {
      intent: { verdict: recordedVerdict, reviewer, receiptJson, feedbackJson: null },
      decision: { kind: "approve", verdict: recordedVerdict },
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
