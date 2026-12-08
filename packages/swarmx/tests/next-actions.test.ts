/**
 * Contract tests for Task 7: state-driven next actions and conflict advice.
 *
 * The per-state table is exhaustive over `WorkUnitState`; a new state breaks
 * the typecheck rather than silently producing no advice.
 */
import { describe, expect, test } from "bun:test";

import { catalogToolNames } from "../src/catalog";
import { LocalToolError } from "../src/types";
import type { WorkUnitState } from "../src/workunit/schema";
import { CellBusyError } from "../src/workunit/store";
import {
  HOST_TOOLS,
  conflictAdvice,
  nextActionsForUnit,
  type NextAction,
} from "../src/workunit/next-actions";

const ALL_STATES: readonly WorkUnitState[] = [
  "RESERVED",
  "BOUND",
  "SUBMITTED",
  "IN_REVIEW",
  "APPROVED",
  "PUBLISHING",
  "RETURNING",
  "DONE",
  "CHANGES_REQUESTED",
  "REJECTED",
  "CANCELLED",
  "ABANDONED",
  "REVOKED",
  "FAILED",
];

const CELL = "cell-1";

function unitAt(state: WorkUnitState) {
  return { id: `unit-${state}`, state, cell_id: CELL };
}

/**
 * `swarm_reconcile` is registered by Task 9. Until then it is the single
 * exempted tool name; the Task 9 change removes the exemption.
 */
const TASK_9_EXEMPT_TOOLS = new Set(["swarm_reconcile"]);

function isRealTool(action: NextAction): boolean {
  return (
    catalogToolNames().includes(action.tool) ||
    HOST_TOOLS.includes(action.tool) ||
    TASK_9_EXEMPT_TOOLS.has(action.tool)
  );
}

describe("nextActionsForUnit", () => {
  const effectVariants = [
    { label: "no effects", effects: [] },
    { label: "one unknown", effects: [{ kind: "backend_complete" as const, state: "unknown" as const }] },
    {
      label: "one failed_mandatory",
      effects: [{ kind: "backend_complete" as const, state: "failed_mandatory" as const }],
    },
  ];

  for (const state of ALL_STATES) {
    for (const variant of effectVariants) {
      test(`${state} with ${variant.label} names only real tools`, () => {
        const actions = nextActionsForUnit(unitAt(state), variant.effects);
        for (const action of actions) {
          expect(isRealTool(action)).toBe(true);
          expect(action.why.length).toBeGreaterThan(0);
        }
      });
    }
  }

  test("PUBLISHING and RETURNING lead with swarm_reconcile for the cell", () => {
    for (const state of ["PUBLISHING", "RETURNING"] as const) {
      const [first] = nextActionsForUnit(unitAt(state), []);
      expect(first?.tool).toBe("swarm_reconcile");
      expect(first?.args).toEqual({ cell_id: CELL });
    }
  });

  test("SUBMITTED and IN_REVIEW lead with swarm_review", () => {
    for (const state of ["SUBMITTED", "IN_REVIEW"] as const) {
      const [first] = nextActionsForUnit(unitAt(state), []);
      expect(first?.tool).toBe("swarm_review");
      expect(first?.args).toEqual({ cell_id: CELL });
    }
  });

  test("CHANGES_REQUESTED leads with swarm_spawn_retry", () => {
    const [first] = nextActionsForUnit(unitAt("CHANGES_REQUESTED"), []);
    expect(first?.tool).toBe("swarm_spawn_retry");
    expect(first?.args).toEqual({ cell_id: CELL });
  });

  test("DONE has no next action", () => {
    expect(nextActionsForUnit(unitAt("DONE"), [])).toEqual([]);
  });

  test("an unknown effect adds the reconcile action for a live unit", () => {
    const actions = nextActionsForUnit(unitAt("IN_REVIEW"), [
      { kind: "backend_complete", state: "unknown" },
    ]);
    expect(actions.map((action) => action.tool)).toContain("swarm_reconcile");
  });
});

describe("conflictAdvice", () => {
  test("a live-WorkUnit conflict names the unit id and its state", () => {
    const error = new CellBusyError(CELL, { unitId: "unit-live", state: "IN_REVIEW" });
    const advice = conflictAdvice(error);
    expect(advice.message).toContain("unit-live");
    expect(advice.message).toContain("IN_REVIEW");
    expect(advice.nextActions.map((action) => action.tool)).toContain("swarm_review");
  });

  test("unknown errors pass through unchanged with no actions", () => {
    const advice = conflictAdvice(new Error("boom"));
    expect(advice.message).toBe("boom");
    expect(advice.nextActions).toEqual([]);
  });
});

describe("LocalToolError payload", () => {
  test("serializes nextActions as next_actions", () => {
    const error = new LocalToolError("swarm_complete", "conflict", "cell is busy", [
      { tool: "swarm_review", args: { cell_id: CELL }, why: "review the submission" },
    ]);
    const payload = JSON.parse(JSON.stringify(error)) as Record<string, unknown>;
    expect(payload.next_actions).toEqual([
      { tool: "swarm_review", args: { cell_id: CELL }, why: "review the submission" },
    ]);
    expect(payload.code).toBe("conflict");
  });

  test("omits next_actions when there is no advice", () => {
    const error = new LocalToolError("swarm_complete", "invalid_input", "bad input");
    expect(JSON.parse(JSON.stringify(error))).not.toHaveProperty("next_actions");
  });
});
