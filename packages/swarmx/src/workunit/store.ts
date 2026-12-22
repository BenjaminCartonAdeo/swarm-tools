/**
 * WorkUnit store barrel.
 *
 * The implementation lives in `./store/`, grouped by concern: schema-neutral
 * errors and types, the transition primitive, the unit lifecycle, effect rows,
 * review decisions/amendments, reservation, mission close/cascade and operator
 * commands. This module re-exports the unchanged public surface.
 */
export type {
  CompletionAmendment,
  MissionCloseFence,
  ReserveWorkUnitInput,
  RetryWorkUnitInput,
  ReviewDecision,
  ReviewEffectSpec,
  ReviewIntent,
  SubmitWorkUnitInput,
  WorkUnitPatch,
} from "./store/types.js";
export type { LegalTransitionKey } from "./store/transitions.js";

export {
  AmendmentConflictError,
  AssignmentMismatchError,
  BudgetExceededError,
  BudgetGateError,
  BudgetPolicyError,
  CallSettledError,
  CellBusyError,
  EffectReplayConflictError,
  EffectsNotSettledError,
  FenceConflictError,
  IdempotencyConflictError,
  IllegalTransitionError,
  InvalidPatchError,
  InvalidRevokeReasonError,
  LiveMissionError,
  MissionClosedError,
  MissionFenceConflictError,
  MissionNotDrainedError,
  MissionOwnerMismatchError,
  ReservationConflictError,
  RetryNotAllowedError,
  ReviewIntentConflictError,
  SubmissionConflictError,
  WorkerSessionMismatchError,
  WorkUnitNotFoundError,
} from "./store/errors.js";

export { transitionWorkUnit } from "./store/transitions.js";

export {
  beginReviewWorkUnit,
  bindWorkUnit,
  cancelSubmittedWorkUnit,
  failDispatch,
  getMissionBudgetUsed,
  getWorkUnit,
  startPublishing,
  submitWorkUnit,
} from "./store/unit.js";

export { finalizePublish, finalizeReturn, insertReviewEffects } from "./store/effects.js";

export {
  activeWaivers,
  amendWorkUnitCompletion,
  applyReviewDecision,
  blockReview,
  DEFAULT_REVIEW_DEADLINE_MS,
  effectiveCompletionFiles,
  ensureReviewDeadline,
  expireReview,
  parseCompletionAmendment,
  recordCompletionSource,
  recordReviewIntent,
  recordWaiver,
  resumeReview,
  revokeWaiver,
} from "./store/review.js";
export type { CompletionSource, ReviewWaiver, ReviewWaiverInput } from "./store/review.js";

export { recordLegacyAssignment, reserveWorkUnit, retryWorkUnit } from "./store/reserve.js";

export {
  beginMissionClose,
  cascadeMissionClose,
  escalateMissionCloseIntent,
  finishMissionClose,
  getMissionByPk,
  setMissionConsolidation,
  TERMINAL_WORK_UNIT_STATES_SQL,
} from "./store/mission.js";

export {
  completeDowngrade,
  getOrCreateHostInstanceId,
  hasLiveMission,
  isDowngradePending,
  requestDowngrade,
  revokeWorkUnit,
} from "./store/operator.js";
