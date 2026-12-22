/**
 * State-driven next actions and conflict advice.
 *
 * Every unit state maps to the tools that can move it forward. The table is a
 * `Record<WorkUnitState, …>` so adding a state without advice fails the
 * typecheck instead of silently producing an empty payload.
 */
import { firstIssueText, readReviewFeedback } from "./review-feedback.js";
import type { WorkUnitEffect, WorkUnitState } from "./schema.js";
import { CellBusyError } from "./store.js";

/** One tool call the caller can run next, with the reason it helps. */
export interface NextAction {
  readonly tool: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly why: string;
}

/** Tools served by the host rather than the swarmx catalogue. */
export const HOST_TOOLS: readonly string[] = ["subagent", "question"];

type UnitView = {
  readonly id: string;
  readonly state: WorkUnitState;
  readonly cell_id: string | null;
  readonly review_verdict?: string | null;
  readonly review_feedback_json?: string | null;
};

/** The subset of a unit the action table needs; review fields enrich the advice. */
type NextActionUnit = Pick<UnitView, "id" | "state" | "cell_id"> &
  Partial<Pick<UnitView, "review_verdict" | "review_feedback_json">>;

function cellArgs(cellId: string | null): Record<string, unknown> | undefined {
  return cellId === null ? undefined : { cell_id: cellId };
}

/** Canonical retry action; both the cell view and the mission view reuse it. */
export function retryAction(cellId: string | null, why: string): NextAction {
  return { tool: "swarm_spawn_retry", args: cellArgs(cellId), why };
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

/** Advances a unit in a given state, before effect-specific adjustments. */
const STATE_ACTIONS: Record<WorkUnitState, (unit: UnitView) => NextAction[]> = {
  RESERVED: (unit) => [
    {
      tool: "swarm_subtask_prompt",
      args: cellArgs(unit.cell_id),
      why: "The worker still needs its rendered prompt before it can start.",
    },
    { tool: "swarm_mission_status", why: "Check the mission's dispatch progress." },
  ],
  BOUND: (unit) => [
    {
      tool: "swarm_subtask_prompt",
      ...(unit.cell_id === null ? {} : { args: { bead_id: unit.cell_id } }),
      why: "Read the frozen cell prompt before following up with the bound worker.",
    },
    {
      tool: "swarm_mission_status",
      why: `Unit ${unit.id} is bound to a worker; watch for its submission.`,
    },
  ],
  SUBMITTED: (unit) => [
    {
      tool: "swarm_review",
      args: cellArgs(unit.cell_id),
      why: "The worker submitted evidence; the coordinator must review the scoped diff.",
    },
  ],
  REVIEW_BLOCKED: () => [{ tool: "swarm_reconcile", why: "resume the blocked review after the scope issue is fixed" }],
  IN_REVIEW: (unit) => [
    {
      tool: "swarm_review",
      args: cellArgs(unit.cell_id),
      why: "The submission is still awaiting a coordinator decision.",
    },
  ],
  APPROVED: (unit) => [
    {
      tool: "swarm_mission_status",
      why: `Unit ${unit.id} is approved but not yet publishing; inspect the mission effects.`,
    },
  ],
  PUBLISHING: (unit) => [
    {
      tool: "swarm_reconcile",
      args: cellArgs(unit.cell_id),
      why: "Drain the publishing effects and finalize the cell.",
    },
    { tool: "swarm_mission_status", why: "Confirm the publish effects completed." },
  ],
  RETURNING: (unit) => [
    {
      tool: "swarm_reconcile",
      args: cellArgs(unit.cell_id),
      why: "Drain the return effects and move the unit to CHANGES_REQUESTED.",
    },
    { tool: "swarm_mission_status", why: "Confirm the feedback effects completed." },
  ],
  DONE: () => [],
  CHANGES_REQUESTED: (unit) => [
    retryAction(unit.cell_id, "The review requested changes; respawn the cell with the feedback."),
    { tool: "swarm_mission_status", why: "Check the mission budget before retrying." },
  ],
  REJECTED: (unit) => [
    retryAction(unit.cell_id, `Unit ${unit.id} was rejected; retry only if the mission allows it.`),
  ],
  CANCELLED: () => [],
  ABANDONED: () => [],
  REVOKED: () => [],
  FAILED: (unit) => [
    {
      tool: "swarm_mission_status",
      why: `Unit ${unit.id} failed; inspect the mission for the failure cause.`,
    },
  ],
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
    {
      tool: "swarm_reconcile",
      args: cellArgs(unit.cell_id),
      why: "An effect is unconfirmed or failed mandatorily; reconcile it before proceeding.",
    },
  ];
}

/** Appends the reviewer's first issue to an advice line, when there is one. */
export function withFirstIssue(why: string, issue: string | undefined): string {
  return issue === undefined ? why : `${why} First issue: ${issue}`;
}

/**
 * Next actions for one unit: its state entry plus any effect-driven repair.
 *
 * A `CHANGES_REQUESTED` unit names the reviewer's first issue in the retry
 * `why`, so the coordinator no longer has to read the closed cell reason.
 *
 * @param unit - at least the id, state and cell id of the unit; the review
 *   fields, when present, enrich the retry advice.
 * @param effects - effect rows of that unit, used only to detect stuck work.
 */
export function nextActionsForUnit(
  unit: NextActionUnit,
  effects: readonly Pick<WorkUnitEffect, "kind" | "state">[],
): NextAction[] {
  const actions = dedupeNextActions(withEffectActions(unit, effects, STATE_ACTIONS[unit.state](unit)));
  if (unit.state !== "CHANGES_REQUESTED") return actions;
  const feedback = readReviewFeedback(unit);
  const firstIssue = feedback === null ? undefined : firstIssueText(feedback.issues);
  if (firstIssue === undefined) return actions;
  return actions.map((action) =>
    action.tool === "swarm_spawn_retry" ? { ...action, why: withFirstIssue(action.why, firstIssue) } : action,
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
