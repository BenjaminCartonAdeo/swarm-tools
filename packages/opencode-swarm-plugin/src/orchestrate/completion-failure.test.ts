import { describe, expect, test } from "bun:test";
import {
  classifyCompletionFailure,
  type CompletionFailedStep,
} from "./completion-failure.js";

describe("classifyCompletionFailure", () => {
  const cases: Array<[string, CompletionFailedStep]> = [
    ["verification gate failed", "Verification Gate (typecheck/tests)"],
    ["invalid evaluation format", "Self-evaluation parsing"],
    ["bead not found", "Bead close"],
    ["closeCell exploded", "Bead close"],
    ["memory store unavailable", "Memory storage (non-fatal)"],
    ["semantic index unavailable", "Memory storage (non-fatal)"],
    ["reservation release failed", "File reservation release"],
    ["could not release lock", "File reservation release"],
    ["failed to send completion message", "Swarm mail notification"],
    ["mail transport down", "Swarm mail notification"],
    ["something unexpected", "unknown"],
  ];

  for (const [message, expected] of cases) {
    test(`classifies ${JSON.stringify(message)} as ${expected}`, () => {
      expect(classifyCompletionFailure(message)).toBe(expected);
    });
  }

  test("first matching rule wins (verification before close)", () => {
    expect(
      classifyCompletionFailure("verification failed during close"),
    ).toBe("Verification Gate (typecheck/tests)");
  });

  test("empty message is unknown", () => {
    expect(classifyCompletionFailure("")).toBe("unknown");
  });
});
