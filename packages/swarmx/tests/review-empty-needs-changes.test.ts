/**
 * An empty `needs_changes` must be refused before anything is written.
 *
 * The backend already rejects a `needs_changes` without issues, but only when
 * the effect runs: the unit had already moved to RETURNING, the effect ended
 * `failed_mandatory`, and the mission stalled (run 16, C2). Refusing in the
 * effect plan keeps the submission live so the coordinator can correct course.
 */
import { describe, expect, test } from "bun:test";

import { ReviewPayloadError, reviewEffectPlan } from "../src/workunit/commands/review-plan";

const UNIT = {
  id: "unit-1",
  fence: 4,
  state: "IN_REVIEW",
  review_by: "ses-coord",
  worker_agent: "swarm/swarm-worker",
  cell_id: "cell-1",
  evidence_json: "{}",
};

describe("reviewEffectPlan needs_changes", () => {
  test("refuses an empty issue list before writing anything", () => {
    expect(() =>
      reviewEffectPlan(UNIT as never, {
        unitId: "unit-1",
        status: "needs_changes",
        feedback: [],
        projectPath: "/tmp/project",
      }),
    ).toThrow(ReviewPayloadError);
  });

  test("refuses an empty JSON issue string", () => {
    expect(() =>
      reviewEffectPlan(UNIT as never, {
        unitId: "unit-1",
        status: "needs_changes",
        feedback: "[]",
        projectPath: "/tmp/project",
      }),
    ).toThrow(ReviewPayloadError);
  });

  test("accepts at least one issue", () => {
    const plan = reviewEffectPlan(UNIT as never, {
      unitId: "unit-1",
      status: "needs_changes",
      feedback: [{ message: "fix the import" }],
      projectPath: "/tmp/project",
    });
    expect(plan.intent.verdict).toBe("needs_changes");
    expect(plan.effects).toHaveLength(1);
  });
});
