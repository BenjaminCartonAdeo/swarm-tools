/**
 * Containment tests for the local verification gate.
 *
 * Each escape vector (absolute path, `..` traversal, outgoing symlink) plants a
 * marker write in the would-be test so a marker file appearing proves the test
 * was executed outside the project — which must never happen.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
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

describe("runLocalVerification manifest validation", () => {
  test("parses touched JSON/YAML manifests when no other check can run", () => {
    const root = tempRoot("swarmx-verify-manifest-ok-");
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "config-only", version: "1.0.0" }, null, 2),
    );
    const workflow = join(root, ".github", "workflows", "ci.yml");
    mkdirSync(dirname(workflow), { recursive: true });
    writeFileSync(workflow, "name: ci\non: [push]\njobs:\n  build:\n    runs-on: ubuntu-latest\n");

    const result = runLocalVerification(root, ["package.json", ".github/workflows/ci.yml"]);

    expect(result.passed).toBe(true);
    expect(result.summary).toBe("Local verification passed");
    // No tsconfig and no test files: the first two steps are skipped.
    expect(result.steps.find((step) => step.name === "typecheck")?.skipped).toBe(true);
    expect(result.steps.find((step) => step.name === "tests")?.skipped).toBe(true);
    const manifest = result.steps.find((step) => step.name === "manifest");
    expect(manifest?.skipped).toBeUndefined();
    expect(manifest?.exitCode).toBe(0);
    expect(manifest?.passed).toBe(true);
  });

  test("accepts a commented tsconfig.json (JSONC, as TypeScript accepts it)", () => {
    const root = tempRoot("swarmx-verify-manifest-jsonc-");
    // Nested on purpose: a tsconfig at the project root would make the typecheck
    // step run, which is the path this test is not about.
    const nested = join(root, ".opencode", "plugins", "pkg");
    mkdirSync(nested, { recursive: true });
    writeFileSync(
      join(nested, "tsconfig.json"),
      `{
  // TypeScript settings; comments are legal in a tsconfig.
  "compilerOptions": {
    "strict": true, /* trailing comma follows */
    "lib": ["ES2022",],
  },
}
`,
    );

    const result = runLocalVerification(root, [".opencode/plugins/pkg/tsconfig.json"]);

    expect(result.passed).toBe(true);
    const manifest = result.steps.find((step) => step.name === "manifest");
    expect(manifest?.passed).toBe(true);
  });

  test("keeps string content intact while stripping JSONC syntax", () => {
    const root = tempRoot("swarmx-verify-manifest-jsonc-strings-");
    writeFileSync(
      join(root, "package.json"),
      `{
  "name": "a,}b",
  "script": "echo // not a comment",
  "glob": "src/*.ts",
}
`,
    );

    const result = runLocalVerification(root, ["package.json"]);

    expect(result.passed).toBe(true);
  });

  test("fails the manifest step when a touched JSON manifest is invalid", () => {
    const root = tempRoot("swarmx-verify-manifest-bad-");
    writeFileSync(join(root, "package.json"), "{");

    const result = runLocalVerification(root, ["package.json"]);

    expect(result.passed).toBe(false);
    const manifest = result.steps.find((step) => step.name === "manifest");
    expect(manifest?.passed).toBe(false);
    expect(manifest?.exitCode).toBe(1);
    expect(manifest?.error).toContain("package.json");
  });

  test("keeps failing closed when only non-manifest files are touched", () => {
    const root = tempRoot("swarmx-verify-manifest-none-");
    writeFileSync(join(root, "notes.txt"), "plain text");

    const result = runLocalVerification(root, ["notes.txt"]);

    expect(result.passed).toBe(false);
    expect(result.summary).toBe("No local verification checks were executed");
    expect(result.steps.find((step) => step.name === "manifest")).toBeUndefined();
    expect(result.steps.every((step) => step.skipped === true)).toBe(true);
  });
});

describe("runLocalVerification typecheck step", () => {
  /** Stub Bun.spawnSync so typecheck runs without spawning a real tsc. */
  function withSpawnResult(
    exitCode: number,
    stderr: string,
    run: () => void,
  ): void {
    const spy = spyOn(Bun, "spawnSync").mockImplementation((() => ({
      exitCode,
      stdout: Buffer.from(""),
      stderr: Buffer.from(stderr),
    })) as unknown as typeof Bun.spawnSync);
    try {
      run();
    } finally {
      spy.mockRestore();
    }
  }

  test("skips typecheck when the project has no tsconfig.json", () => {
    const root = tempRoot("swarmx-verify-no-tsconfig-");
    writeFileSync(join(root, "notes.txt"), "plain text");

    const result = runLocalVerification(root, ["notes.txt"]);

    const typecheck = result.steps.find((step) => step.name === "typecheck");
    expect(typecheck?.passed).toBe(true);
    expect(typecheck?.skipped).toBe(true);
    expect(typecheck?.skipReason).toBe("No tsconfig.json");
    expect(typecheck?.exitCode).toBeUndefined();
  });

  test("captures exitCode and stderr error when typecheck fails", () => {
    const root = tempRoot("swarmx-verify-tsc-fail-");
    writeFileSync(join(root, "tsconfig.json"), "{}\n");
    writeFileSync(join(root, "notes.txt"), "plain text");

    withSpawnResult(2, "src/a.ts(1,1): error TS2322", () => {
      const result = runLocalVerification(root, ["notes.txt"]);

      expect(result.passed).toBe(false);
      expect(result.summary).toBe("Local verification failed");
      const typecheck = result.steps.find((step) => step.name === "typecheck");
      expect(typecheck?.command).toBe("bunx tsc --noEmit");
      expect(typecheck?.passed).toBe(false);
      expect(typecheck?.exitCode).toBe(2);
      expect(typecheck?.error).toContain("error TS2322");
      expect(typecheck?.skipped).toBeUndefined();
    });
  });

  test("marks typecheck passed with exitCode 0 when tsc succeeds", () => {
    const root = tempRoot("swarmx-verify-tsc-ok-");
    writeFileSync(join(root, "tsconfig.json"), "{}\n");
    writeFileSync(join(root, "notes.txt"), "plain text");

    withSpawnResult(0, "", () => {
      const result = runLocalVerification(root, ["notes.txt"]);

      expect(result.passed).toBe(true);
      const typecheck = result.steps.find((step) => step.name === "typecheck");
      expect(typecheck?.command).toBe("bunx tsc --noEmit");
      expect(typecheck?.passed).toBe(true);
      expect(typecheck?.exitCode).toBe(0);
      expect(typecheck?.output).toBeUndefined();
      expect(typecheck?.error).toBeUndefined();
    });
  });
});
