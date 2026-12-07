/**
 * Containment tests for the local verification gate.
 *
 * Each escape vector (absolute path, `..` traversal, outgoing symlink) plants a
 * marker write in the would-be test so a marker file appearing proves the test
 * was executed outside the project — which must never happen.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { runLocalVerification } from "../src/local-verification";

const roots: string[] = [];

/** Create a disposable temp directory, cleaned up after each test. */
function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
});

const PASSING_TEST = `import { test, expect } from "bun:test";

test("passes", () => {
  expect(1).toBe(1);
});
`;

/** A test that writes `marker` when executed, proving an escape ran it. */
function markerWritingTest(marker: string): string {
  return `import { test } from "bun:test";
import { writeFileSync } from "node:fs";

test("must never run outside the project", () => {
  writeFileSync(${JSON.stringify(marker)}, "executed");
});
`;
}

describe("runLocalVerification containment", () => {
  test("runs a legitimate test file inside the project", () => {
    const root = tempRoot("swarmx-verify-ok-");
    const testFile = join(root, "src", "good.test.ts");
    mkdirSync(dirname(testFile), { recursive: true });
    writeFileSync(testFile, PASSING_TEST);

    const result = runLocalVerification(root, ["src/good.test.ts"]);

    expect(result.passed).toBe(true);
    expect(result.summary).toBe("Local verification passed");
    // No tsconfig in the temp project: typecheck is skipped, tests do run.
    expect(result.steps.find((step) => step.name === "typecheck")?.skipped).toBe(true);
    const tests = result.steps.find((step) => step.name === "tests");
    expect(tests?.skipped).toBeUndefined();
    expect(tests?.passed).toBe(true);
  });

  test("accepts an absolute path that canonicalises inside the project", () => {
    const root = tempRoot("swarmx-verify-abs-ok-");
    const testFile = join(root, "src", "good.test.ts");
    mkdirSync(dirname(testFile), { recursive: true });
    writeFileSync(testFile, PASSING_TEST);

    const result = runLocalVerification(root, [testFile]);

    expect(result.passed).toBe(true);
  });

  test("refuses an absolute test path outside the project without executing it", () => {
    const root = tempRoot("swarmx-verify-abs-");
    const outside = tempRoot("swarmx-verify-outside-");
    const marker = join(outside, "executed.marker");
    const outsideTest = join(outside, "outside.test.ts");
    writeFileSync(outsideTest, markerWritingTest(marker));

    const result = runLocalVerification(root, [outsideTest]);

    expect(result.passed).toBe(false);
    const tests = result.steps.find((step) => step.name === "tests");
    expect(tests?.passed).toBe(false);
    expect(tests?.error).toBe(`Unsafe path escapes project root: ${outsideTest}`);
    expect(existsSync(marker)).toBe(false);
  });

  test("refuses a `../` traversal without executing the outside test", () => {
    const root = tempRoot("swarmx-verify-trav-");
    const outside = tempRoot("swarmx-verify-trav-out-");
    const marker = join(outside, "executed.marker");
    const outsideTest = join(outside, "escape.test.ts");
    writeFileSync(outsideTest, markerWritingTest(marker));
    const relative = `../${basename(outside)}/escape.test.ts`;

    const result = runLocalVerification(root, [relative]);

    expect(result.passed).toBe(false);
    const tests = result.steps.find((step) => step.name === "tests");
    expect(tests?.passed).toBe(false);
    expect(tests?.error).toBe(`Unsafe path escapes project root: ${relative}`);
    expect(existsSync(marker)).toBe(false);
  });

  test("refuses a symlink escaping the project without executing the target", () => {
    const root = tempRoot("swarmx-verify-link-");
    const outside = tempRoot("swarmx-verify-link-out-");
    const marker = join(outside, "executed.marker");
    const outsideTest = join(outside, "linked.test.ts");
    writeFileSync(outsideTest, markerWritingTest(marker));
    const link = join(root, "src", "escape.test.ts");
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(outsideTest, link);

    const result = runLocalVerification(root, ["src/escape.test.ts"]);

    expect(result.passed).toBe(false);
    const tests = result.steps.find((step) => step.name === "tests");
    expect(tests?.passed).toBe(false);
    expect(tests?.error).toBe("Unsafe path escapes project root: src/escape.test.ts");
    expect(existsSync(marker)).toBe(false);
  });

  test("fails closed when the project root is absent or not a directory", () => {
    const base = tempRoot("swarmx-verify-root-");
    const notADirectory = join(base, "not-a-dir");
    writeFileSync(notADirectory, "not a directory");

    const candidates: Array<string | undefined> = [
      undefined,
      "",
      join(base, "missing"),
      notADirectory,
    ];
    for (const candidate of candidates) {
      const result = runLocalVerification(candidate, ["src/good.test.ts"]);
      expect(result.passed).toBe(false);
      expect(result.steps).toHaveLength(2);
      expect(result.steps.every((step) => step.passed === false)).toBe(true);
      expect(result.summary).toContain("Local verification failed");
    }
  });
});
