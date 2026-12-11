export class ForcedCloseNotAllowedError extends Error {
  constructor(missionId: string) {
    super(`Mission ${missionId} has live WorkUnits without failed_mandatory evidence`);
    this.name = "ForcedCloseNotAllowedError";
  }
}

export class EffectNotFoundError extends Error {
  constructor(effectId: string) {
    super(`WorkUnit effect ${effectId} was not found`);
    this.name = "EffectNotFoundError";
  }
}

export class EffectClaimConflictError extends Error {
  constructor(effectId: string) {
    super(`WorkUnit effect ${effectId} is not owned by the current claim`);
    this.name = "EffectClaimConflictError";
  }
}

/**
 * Port error contract: a port MUST throw `DefiniteEffectError` when the external
 * tool definitively rejected the request (no side effect happened or can happen).
 * Any other thrown value is treated as ambiguous: the side effect may or may not
 * have happened, so mandatory effects are recorded as `unknown` and reconciled
 * on the next run. A port that resolves (does not throw) signals acceptance.
 */
export class DefiniteEffectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DefiniteEffectError";
  }
}
