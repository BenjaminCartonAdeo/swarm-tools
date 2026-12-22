export type WorkUnitPatch =
  | { kind: "bind"; workerSession: string; workerAgent: string }
  | { kind: "submit"; evidenceHash: string; diffHash: string; evidenceJson: string }
  | { kind: "begin_review"; reviewBy: string; reviewDiffHash?: string | null }
  | { kind: "approve"; reviewVerdict: string }
  | { kind: "request_changes"; reviewVerdict: string; reviewFeedbackJson: string }
  | { kind: "reject"; reviewVerdict: string; reason: string }
  | { kind: "review_blocked"; reasonCode: "review_blocked" | "review_timeout" | "review_unavailable"; reason: string }
  | { kind: "review_resume"; deadlineAt: number }
  | { kind: "start_publish" }
  | { kind: "finalize" }
  | { kind: "finalize_return" }
  | { kind: "dispatch_failed"; errorJson: string }
  | { kind: "fail"; errorJson: string; reason?: string }
  | { kind: "cancel"; reason: string }
  | { kind: "abandon"; reason: string }
  | { kind: "revoke"; reason: string };

export type PatchKind = WorkUnitPatch["kind"];

export interface ReserveWorkUnitInput {
  project: string;
  missionId: string;
  sessionId: string;
  workerAgent: string;
  callId: string;
  dispatchToken: string;
  cellId: string;
  budgetCharge: number;
  idemKey: string;
  attemptNo: number;
  retryOf?: string;
}

export interface RetryWorkUnitInput {
  priorUnitId: string;
  sessionId: string;
  workerAgent: string;
  callId: string;
  dispatchToken: string;
  budgetCharge: number;
}

export interface MissionCloseFence {
  missionPk: string;
  expectedFence: number;
  ownerSessionId: string;
  /** Why the mission is closing; persisted as `meta_json.cancel.reason` for cancel/abandon. */
  reason?: string;
  /** Session that asked for the close; persisted as `meta_json.cancel.actor`. */
  actor?: string;
}

export interface SubmitWorkUnitInput {
  unitId: string;
  workerSessionId: string;
  evidenceJson: string;
  evidenceHash: string;
  diffHash: string;
}

export interface ReviewIntent {
  verdict: string;
  reviewer: string;
  receiptJson: string | null;
  feedbackJson: string | null;
}

export interface ReviewEffectSpec {
  effectId: string;
  kind: "backend_complete" | "backend_feedback";
  mandatory: boolean;
  operationId: string;
  requestJson: string;
  unitFence: number;
}

/** The reviewer's verdict, kept separate from the verification fact. */
export type ReviewVerdict = "approved" | "needs_changes" | "rejected";

export type ReviewDecision =
  | { kind: "approve"; verdict: string }
  | { kind: "request_changes"; verdict: string; feedbackJson: string }
  | { kind: "reject"; verdict: string; reason: string };

export interface CompletionAmendment {
  version: 1;
  filesTouched: string[];
  reason: string;
  amendedAt: number;
  workerSessionId: string;
  workerAgentId: string;
}
