/**
 * Empty diff approval guard: an empty diff (sha256 of "") is never treated as
 * doc-only evidence and requires an explicit verification receipt even for
 * doc-only file lists.
 */
import { describe, expect, test } from "bun:test";

import { EMPTY_DIFF_HASH } from "../src/tools/review/diff";
import {
  ReviewReceiptRequiredError,
  reviewEffectPlan,
} from "../src/workunit/commands/review-plan";

function unit(overrides: Record<string, unknown> = {}) {
  return {
    id: "unit-1",
    fence: 4,
    state: "IN_REVIEW",
    review_by: "ses-coord",
    worker_agent: "swarm/swarm-worker",
    worker_session: "ses-worker",
    cell_id: "cell-1",
    evidence_json: JSON.stringify({ filesTouched: ["README.md", "docs/guide.md"], summary: "done" }),
    completion_amendment_json: null,
    review_diff_hash: null,
    ...overrides,
  };
}

const approvalInput = {
  unitId: "unit-1",
  status: "unverifiable" as const,
  verdict: "approved" as const,
  summary: "done",
  projectPath: "/tmp/project",
};

describe("empty diff approval guard", () => {
  test("EMPTY_DIFF_HASH is the sha256 of the empty string", () => {
    expect(EMPTY_DIFF_HASH).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  test("doc-only files with a non-empty diff are receipt-exempt", () => {
    expect(() => reviewEffectPlan(unit() as never, approvalInput)).not.toThrow();
  });

  test("doc-only files with an empty diff hash require a receipt", () => {
    expect(() =>
      reviewEffectPlan(unit({ review_diff_hash: EMPTY_DIFF_HASH }) as never, approvalInput),
    ).toThrow(ReviewReceiptRequiredError);
  });

  test("doc-only files with an explicit receipt and empty diff can be approved", () => {
    const plan = reviewEffectPlan(
      unit({ review_diff_hash: EMPTY_DIFF_HASH }) as never,
      { ...approvalInput, receipt: { verification: { passed: true }, files_touched: ["README.md"] } },
    );
    expect(plan.decision.kind).toBe("approve");
  });

  test("empty file list is never doc-only evidence, even with an explicit verdict", () => {
    expect(() =>
      reviewEffectPlan(unit({ evidence_json: JSON.stringify({ filesTouched: [], summary: "done" }) }) as never, approvalInput),
    ).toThrow(ReviewReceiptRequiredError);
  });
});
