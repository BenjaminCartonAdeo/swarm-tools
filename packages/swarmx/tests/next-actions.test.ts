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
  declaredFailureClass,
  ensureNextAction,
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

function isRealTool(action: NextAction): boolean {
  return (
    catalogToolNames().includes(action.tool) ||
    HOST_TOOLS.includes(action.tool)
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

  test("every action carries a non-empty human next_action", () => {
    for (const state of ALL_STATES) {
      for (const action of nextActionsForUnit(unitAt(state), [])) {
        expect(typeof action.next_action).toBe("string");
        expect((action.next_action ?? "").trim().length).toBeGreaterThan(0);
      }
    }
  });

  test("FAILED(environment_blocked) is never offered a retry", () => {
    const unit = {
      ...unitAt("FAILED"),
      attempt_no: 1,
      error_json: JSON.stringify({ failure_class: "environment_blocked", reason: "artifactory 401" }),
    };
    const actions = nextActionsForUnit(unit, []);
    expect(actions.map((action) => action.tool)).not.toContain("swarm_spawn_retry");
    expect(actions.map((action) => action.tool)).toContain("swarm_reconcile");
    expect(actions[0]?.next_action ?? "").toMatch(/human|prerequisite/i);
  });

  test("FAILED at the retry ceiling is not retried", () => {
    const unit = {
      ...unitAt("FAILED"),
      attempt_no: 3,
      error_json: JSON.stringify({ failure_class: "transient", reason: "429" }),
    };
    expect(nextActionsForUnit(unit, []).map((action) => action.tool)).not.toContain("swarm_spawn_retry");
  });

  test("CHANGES_REQUESTED with needs_changes and no issues does not fabricate an issue", () => {
    const unit = {
      ...unitAt("CHANGES_REQUESTED"),
      review_verdict: "needs_changes",
      review_feedback_json: JSON.stringify({ issues: [] }),
    };
    const actions = nextActionsForUnit(unit, []);
    expect(actions.map((action) => action.tool)[0]).toBe("swarm_spawn_retry");
    for (const action of actions) expect(action.why).not.toContain("First issue");
  });

  test("SUBMITTED at the retry ceiling offers swarm_cancel_completion", () => {
    const unit = { ...unitAt("SUBMITTED"), attempt_no: 3 };
    const actions = nextActionsForUnit(unit, []);
    expect(actions[0]?.tool).toBe("swarm_review");
    expect(actions.map((action) => action.tool)).toContain("swarm_cancel_completion");
  });

  test("REVIEW_BLOCKED offers swarm_reconcile", () => {
    const actions = nextActionsForUnit(unitAt("REVIEW_BLOCKED"), []);
    expect(actions.map((action) => action.tool)).toContain("swarm_reconcile");
  });

  test("CHANGES_REQUESTED at the retry ceiling stops offering a retry", () => {
    const unit = { ...unitAt("CHANGES_REQUESTED"), attempt_no: 3 };
    const actions = nextActionsForUnit(unit, []);
    expect(actions.map((action) => action.tool)).not.toContain("swarm_spawn_retry");
    expect(actions.map((action) => action.tool)).toContain("swarm_mission_status");
    expect(actions[0]?.next_action ?? "").toMatch(/ceiling|human/i);
  });

  test("REJECTED retries below the ceiling and stops at the ceiling", () => {
    const retryable = nextActionsForUnit({ ...unitAt("REJECTED"), attempt_no: 1 }, []);
    expect(retryable[0]?.tool).toBe("swarm_spawn_retry");
    const capped = nextActionsForUnit({ ...unitAt("REJECTED"), attempt_no: 3 }, []);
    expect(capped.map((action) => action.tool)).not.toContain("swarm_spawn_retry");
    expect(capped.map((action) => action.tool)).toContain("swarm_mission_status");
  });

  test("FAILED with invalid JSON falls back to the shared classifier", () => {
    const unit = { ...unitAt("FAILED"), attempt_no: 1, error_json: "artifactory 401 unauthorized" };
    const actions = nextActionsForUnit(unit, []);
    expect(actions.map((action) => action.tool)).not.toContain("swarm_spawn_retry");
    expect(actions[0]?.next_action ?? "").toMatch(/human|prerequisite/i);
  });

  test("FAILED with JSON lacking a declared class falls back to the shared classifier", () => {
    const unit = { ...unitAt("FAILED"), attempt_no: 1, error_json: JSON.stringify({ reason: "provider.go-active 429" }) };
    const actions = nextActionsForUnit(unit, []);
    expect(actions.map((action) => action.tool)).toContain("swarm_spawn_retry");
  });
});

describe("declaredFailureClass", () => {
  test("returns a valid declared class and undefined otherwise", () => {
    expect(declaredFailureClass(JSON.stringify({ failure_class: "transient" }))).toBe("transient");
    expect(declaredFailureClass(JSON.stringify({ failure_class: "environment_blocked" }))).toBe("environment_blocked");
    expect(declaredFailureClass(JSON.stringify({ failure_class: "unknown" }))).toBeUndefined();
    expect(declaredFailureClass(JSON.stringify(["transient"]))).toBeUndefined();
    expect(declaredFailureClass("not json")).toBeUndefined();
  });
});

describe("ensureNextAction", () => {
  test("fills an empty next_action from why, then from the tool name", () => {
    const actions = ensureNextAction([
      { tool: "swarm_review", why: "review it" },
      { tool: "swarm_reconcile", why: "" },
      { tool: "swarm_mission_status", why: "already set", next_action: "keep me" },
    ]);
    expect(actions.map((action) => action.next_action)).toEqual([
      "review it",
      "Run swarm_reconcile.",
      "keep me",
    ]);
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
