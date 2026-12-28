/**
 * State-driven next actions and conflict advice.
 *
 * Every unit state maps to the tools that can move it forward. The table is a
 * `Record<WorkUnitState, …>` so adding a state without advice fails the
 * typecheck instead of silently producing an empty payload.
 *
 * The output is deterministic: same unit + effects -> same actions. Every
 * action carries a non-empty human `next_action` sentence (contract D, V3).
 */
import { classifyFailure, type FailureClass } from "./failure-class.js";
import { firstIssueText, readReviewFeedback } from "./review-feedback.js";
import type { WorkUnitEffect, WorkUnitState } from "./schema.js";
import { CellBusyError } from "./store.js";
import { MAX_TRANSIENT_RETRIES } from "../tools/proxy-rules.js";

/** One tool call the caller can run next, with the reason it helps. */
export interface NextAction {
  readonly tool: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly why: string;
  /** Human-readable next step; always non-empty on `nextActionsForUnit` output. */
  readonly next_action?: string;
}

/** Tools served by the host rather than the swarmx catalogue. */
export const HOST_TOOLS: readonly string[] = ["subagent", "question"];

type UnitView = {
  readonly id: string;
  readonly state: WorkUnitState;
  readonly cell_id: string | null;
  readonly review_verdict?: string | null;
  readonly review_feedback_json?: string | null;
  readonly attempt_no?: number;
  readonly error_json?: string | null;
  readonly reason_code?: string | null;
};

/** The subset of a unit the action table needs; review/failure fields enrich the advice. */
type NextActionUnit = Pick<UnitView, "id" | "state" | "cell_id"> &
  Partial<Pick<UnitView, "review_verdict" | "review_feedback_json" | "attempt_no" | "error_json" | "reason_code">>;

function cellArgs(cellId: string | null): Record<string, unknown> | undefined {
  return cellId === null ? undefined : { cell_id: cellId };
}

/** Builds one action whose human `next_action` is never empty. */
function act(tool: string, why: string, args?: Readonly<Record<string, unknown>>): NextAction {
  const text = why.trim().length > 0 ? why : `Run ${tool} for the next step.`;
  return { tool, ...(args === undefined ? {} : { args }), why: text, next_action: text };
}

/** Canonical retry action; both the cell view and the mission view reuse it. */
export function retryAction(cellId: string | null, why: string): NextAction {
  return act("swarm_spawn_retry", why, cellArgs(cellId));
}

/** Drops duplicate actions (same tool and arguments), keeping the first one. */
export function dedupeNextActions(actions: readonly NextAction[]): NextAction[] {
  const seen = new Set<string>();
  return actions.filter((action) => {
    const key = `${action.tool}:${JSON.stringify(action.args ?? {})}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isFailureClass(value: unknown): value is FailureClass {
  return (
    value === "contract" ||
    value === "environment_blocked" ||
    value === "transient" ||
    value === "terminal"
  );
}

/** Declared `failure_class` from a stored JSON error, or undefined when absent/invalid. */
export function declaredFailureClass(raw: string): FailureClass | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const declared = Reflect.get(parsed, "failure_class");
    return isFailureClass(declared) ? declared : undefined;
  } catch {
    return undefined;
  }
}

function failureClassOf(unit: NextActionUnit): FailureClass | undefined {
  const raw = unit.error_json;
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  return declaredFailureClass(raw) ?? classifyFailure(raw);
}

function isNeverRetried(failure: FailureClass | undefined): boolean {
  return failure === "contract" || failure === "environment_blocked";
}

function retryExhausted(unit: NextActionUnit): boolean {
  const attemptNo = typeof unit.attempt_no === "number" && Number.isFinite(unit.attempt_no) ? unit.attempt_no : 1;
  return attemptNo >= MAX_TRANSIENT_RETRIES;
}

/** Advances a unit in a given state, before effect-specific adjustments. */
const STATE_ACTIONS: Record<WorkUnitState, (unit: UnitView) => NextAction[]> = {
  RESERVED: (unit) => [
    act("swarm_subtask_prompt", "The worker still needs its rendered prompt before it can start.", cellArgs(unit.cell_id)),
    act("swarm_mission_status", "Check the mission's dispatch progress."),
  ],
  BOUND: (unit) => [
    act(
      "swarm_subtask_prompt",
      "Read the frozen cell prompt before following up with the bound worker.",
      unit.cell_id === null ? undefined : { bead_id: unit.cell_id },
    ),
    act("swarm_mission_status", `Unit ${unit.id} is bound to a worker; watch for its submission.`),
  ],
  SUBMITTED: (unit) => [
    act(
      "swarm_review",
      "The worker submitted evidence; the coordinator must review the scoped diff.",
      cellArgs(unit.cell_id),
    ),
    ...(retryExhausted(unit)
      ? [act("swarm_cancel_completion", "The cell reached the retry ceiling; withdraw the submission instead of another review round.", cellArgs(unit.cell_id))]
      : []),
  ],
  REVIEW_BLOCKED: (unit) => [
    act("swarm_reconcile", "resume the blocked review after the scope issue is fixed", cellArgs(unit.cell_id)),
  ],
  IN_REVIEW: (unit) => [
    act(
      "swarm_review",
      "The submission is still awaiting a coordinator decision.",
      cellArgs(unit.cell_id),
    ),
    ...(retryExhausted(unit)
      ? [act("swarm_cancel_completion", "The cell reached the retry ceiling; withdraw the submission instead of another review round.", cellArgs(unit.cell_id))]
      : []),
  ],
  APPROVED: (unit) => [
    act(
      "swarm_mission_status",
      `Unit ${unit.id} is approved but not yet publishing; inspect the mission effects.`,
    ),
  ],
  PUBLISHING: (unit) => [
    act("swarm_reconcile", "Drain the publishing effects and finalize the cell.", cellArgs(unit.cell_id)),
    act("swarm_mission_status", "Confirm the publish effects completed."),
  ],
  RETURNING: (unit) => [
    act("swarm_reconcile", "Drain the return effects and move the unit to CHANGES_REQUESTED.", cellArgs(unit.cell_id)),
    act("swarm_mission_status", "Confirm the feedback effects completed."),
  ],
  DONE: () => [],
  CHANGES_REQUESTED: (unit) => {
    if (retryExhausted(unit)) {
      return [
        act(
          "swarm_mission_status",
          `Unit ${unit.id} requested changes after the ${MAX_TRANSIENT_RETRIES}-attempt ceiling; a human must decide the next step.`,
        ),
      ];
    }
    return [
      retryAction(unit.cell_id, "The review requested changes; respawn the cell with the feedback."),
      act("swarm_mission_status", "Check the mission budget before retrying."),
    ];
  },
  REJECTED: (unit) => {
    if (retryExhausted(unit)) {
      return [
        act(
          "swarm_mission_status",
          `Unit ${unit.id} was rejected after the ${MAX_TRANSIENT_RETRIES}-attempt ceiling; a human must decide the next step.`,
        ),
      ];
    }
    return [retryAction(unit.cell_id, `Unit ${unit.id} was rejected; retry only if the mission allows it.`)];
  },
  CANCELLED: () => [],
  ABANDONED: () => [],
  REVOKED: () => [],
  FAILED: (unit) => {
    const failure = failureClassOf(unit);
    if (isNeverRetried(failure)) {
      return [
        act(
          "swarm_reconcile",
          `Unit ${unit.id} failed with failure_class=${failure} and is never retried; a human must fix the prerequisite, then reconcile.`,
          cellArgs(unit.cell_id),
        ),
      ];
    }
    if (retryExhausted(unit)) {
      return [
        act(
          "swarm_mission_status",
          `Unit ${unit.id} failed after the ${MAX_TRANSIENT_RETRIES}-attempt ceiling; a human must decide the next step.`,
        ),
      ];
    }
    return [
      retryAction(unit.cell_id, `Unit ${unit.id} failed; retry within the ${MAX_TRANSIENT_RETRIES}-attempt ceiling.`),
      act("swarm_mission_status", `Unit ${unit.id} failed; inspect the mission for the failure cause.`),
    ];
  },
};

const RECONCILE_REQUIRED_EFFECT_STATES = new Set(["unknown", "failed_mandatory"]);

/** Appends the effect-driven actions, de-duplicated by tool name. */
function withEffectActions(
  unit: UnitView,
  effects: readonly Pick<WorkUnitEffect, "kind" | "state">[],
  actions: NextAction[],
): NextAction[] {
  if (unit.state === "DONE") return actions;
  const needsReconcile = effects.some((effect) => RECONCILE_REQUIRED_EFFECT_STATES.has(effect.state));
  if (!needsReconcile || actions.some((action) => action.tool === "swarm_reconcile")) return actions;
  return [
    ...actions,
    act(
      "swarm_reconcile",
      "An effect is unconfirmed or failed mandatorily; reconcile it before proceeding.",
      cellArgs(unit.cell_id),
    ),
  ];
}

/** Appends the reviewer's first issue to an advice line, when there is one. */
export function withFirstIssue(why: string, issue: string | undefined): string {
  return issue === undefined ? why : `${why} First issue: ${issue}`;
}

/** Guarantees a non-empty human `next_action` on every returned action. */
export function ensureNextAction(actions: readonly NextAction[]): NextAction[] {
  return actions.map((action) =>
    typeof action.next_action === "string" && action.next_action.trim().length > 0
      ? action
      : { ...action, next_action: action.why.trim().length > 0 ? action.why : `Run ${action.tool}.` },
  );
}

/**
 * Next actions for one unit: its state entry plus any effect-driven repair.
 *
 * A `CHANGES_REQUESTED` unit names the reviewer's first issue in the retry
 * `why`, so the coordinator no longer has to read the closed cell reason. A
 * failed `environment_blocked` or `contract` unit is never offered a retry.
 *
 * @param unit - at least the id, state and cell id of the unit; review/failure
 *   fields, when present, enrich the advice.
 * @param effects - effect rows of that unit, used only to detect stuck work.
 */
export function nextActionsForUnit(
  unit: NextActionUnit,
  effects: readonly Pick<WorkUnitEffect, "kind" | "state">[],
): NextAction[] {
  const actions = dedupeNextActions(withEffectActions(unit, effects, STATE_ACTIONS[unit.state](unit)));
  if (unit.state !== "CHANGES_REQUESTED") return ensureNextAction(actions);
  const feedback = readReviewFeedback(unit);
  const firstIssue = feedback === null ? undefined : firstIssueText(feedback.issues);
  if (firstIssue === undefined) return ensureNextAction(actions);
  return ensureNextAction(
    actions.map((action) =>
      action.tool === "swarm_spawn_retry"
        ? { ...action, why: withFirstIssue(action.why, firstIssue), next_action: withFirstIssue(action.why, firstIssue) }
        : action,
    ),
  );
}

/** Advice for a conflict: a human-readable message plus the next actions. */
export function conflictAdvice(error: unknown): { message: string; nextActions: NextAction[] } {
  if (error instanceof CellBusyError && error.unitId !== null && error.state !== null) {
    return {
      message: describeCellBusy(error),
      nextActions: nextActionsForUnit(
        { id: error.unitId, state: error.state, cell_id: error.cellId },
        [],
      ),
    };
  }
  return { message: error instanceof Error ? error.message : String(error), nextActions: [] };
}

function describeCellBusy(error: CellBusyError): string {
  // Keep the historical wording as a prefix: callers match on it.
  return `${error.message} (unit ${error.unitId}, state ${error.state})`;
}
