import { describe, expect, test } from "bun:test";
import { validateContract } from "./completion-gates.js";

describe("validateContract glob patterns", () => {
  const cases: Array<[string, string, boolean]> = [
    ["exact match", "src/a.ts", "src/a.ts", true],
    ["brace ts alternative", "a.ts", "*.{ts,tsx}", true],
    ["brace tsx alternative", "a.tsx", "*.{ts,tsx}", true],
    ["brace misses other extension", "a.js", "*.{ts,tsx}", false],
    ["double-star nested file", "src/auth/service.ts", "src/auth/**", true],
    ["double-star deep file", "src/auth/deep/service.ts", "src/auth/**", true],
    ["double-star does not match sibling prefix", "src/authx.ts", "src/auth/**", false],
  ];

  test.each(cases)("%s", (_label, touched, pattern, expected) => {
    const result = validateContract([touched], [pattern]);
    expect(result.valid).toBe(expected);
    expect(result.violations).toEqual(expected ? [] : [touched]);
  });

  test("a brace reservation covers each alternative in one touched list", () => {
    expect(validateContract(["src/a.ts", "src/b.tsx"], ["src/*.{ts,tsx}"])).toEqual({
      valid: true,
      violations: [],
    });
  });

  test("out-of-scope files are reported as violations", () => {
    expect(validateContract(["src/auth/service.ts", "src/other.ts"], ["src/auth/**"])).toEqual({
      valid: false,
      violations: ["src/other.ts"],
    });
  });

  test("empty touched list is valid", () => {
    expect(validateContract([], ["src/auth/**"])).toEqual({ valid: true, violations: [] });
  });
});
