import { describe, expect, test } from "bun:test";
import { pathMatches } from "./projections-drizzle.js";

describe("pathMatches", () => {
  const cases: Array<[string, string, string, boolean]> = [
    ["exact match", "src/a.ts", "src/a.ts", true],
    ["brace ts alternative", "a.ts", "*.{ts,tsx}", true],
    ["brace tsx alternative", "a.tsx", "*.{ts,tsx}", true],
    ["brace misses js", "a.js", "*.{ts,tsx}", false],
    ["brace with directory prefix", "src/a.tsx", "src/*.{ts,tsx}", true],
    ["double-star nested", "src/auth/service.ts", "src/auth/**", true],
    ["double-star deep", "src/auth/deep/service.ts", "src/auth/**", true],
    ["double-star sibling prefix", "src/authx.ts", "src/auth/**", false],
    ["double-star ts anywhere", "src/auth/deep/service.ts", "**/*.ts", true],
  ];

  test.each(cases)("%s", (_label, path, pattern, expected) => {
    expect(pathMatches(path, pattern)).toBe(expected);
  });
});
