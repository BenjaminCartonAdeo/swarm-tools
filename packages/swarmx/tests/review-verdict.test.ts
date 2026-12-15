import { expect, test } from "bun:test";
import { decisionTypeFor, resolveReviewVerdict } from "../src/tools/review/verdict.js";

test("unverifiable alone is not an approval", () => {
  expect(resolveReviewVerdict("unverifiable")).toBe("needs_changes");
  expect(resolveReviewVerdict("unverifiable", "approved")).toBe("approved");
});
test("status maps to verdict and decision type", () => {
  expect(resolveReviewVerdict("approved")).toBe("approved");
  expect(resolveReviewVerdict("needs_changes")).toBe("needs_changes");
  expect(resolveReviewVerdict("rejected")).toBe("rejected");
  expect(decisionTypeFor("approved")).toBe("review_approved");
  expect(decisionTypeFor("needs_changes")).toBe("review_needs_changes");
  expect(decisionTypeFor("rejected")).toBe("review_rejected");
});
