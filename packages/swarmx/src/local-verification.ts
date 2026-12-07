/**
 * Local verification gate for swarmx review approvals.
 *
 * Runs the two checks a completion receipt is made of — `tsc --noEmit` and
 * `bun test` on the touched test files — while containing every path inside
 * the canonical project root. Ported out of `catalog.ts` so the containment
 * rules live next to `verify-path.ts` and stay unit-testable.
 *
 * Fail-closed rules:
 * - a missing / non-directory project root aborts before any command runs;
 * - an unsafe `files_touched` entry aborts before the `.test.`/`.spec.` filter
 *   and before any process spawn;
 * - test files are executed by absolute, contained path, never by string
 *   concatenation with the project root.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { resolveCanonicalProjectRoot, safeResolveWithinProject } from "./verify-path";

/** One executed (or skipped) verification step, mirroring the backend gate shape. */
export interface LocalVerificationStep {
  readonly name: string;
  readonly passed: boolean;
  readonly exitCode?: number;
  readonly skipped?: boolean;
  readonly skipReason?: string;
  readonly command?: string;
  readonly output?: string;
  readonly error?: string;
}

export interface LocalVerificationResult {
  readonly passed: boolean;
  readonly summary: string;
  readonly steps: LocalVerificationStep[];
}

const OUTPUT_LIMIT = 1000;

function failedRootResult(reason: string): LocalVerificationResult {
  return {
    passed: false,
    summary: `Local verification failed: ${reason}`,
    steps: [
      { name: "typecheck", passed: false, exitCode: 1, error: reason },
      { name: "tests", passed: false, exitCode: 1, error: reason },
    ],
  };
}

function unsafePathResult(file: string): LocalVerificationResult {
  const error = `Unsafe path escapes project root: ${file}`;
  // Both steps fail without running anything: an aborted gate must never be
  // mistaken for a partially green one.
  return {
    passed: false,
    summary: "Local verification failed: unsafe path",
    steps: [
      { name: "typecheck", passed: false, exitCode: 1, error },
      { name: "tests", passed: false, exitCode: 1, error },
    ],
  };
}

function capture(result: { readonly stdout: Uint8Array; readonly stderr: Uint8Array }): {
  output?: string;
  error?: string;
} {
  return {
    output: result.stdout.toString().slice(0, OUTPUT_LIMIT),
    error: result.stderr.toString().slice(0, OUTPUT_LIMIT),
  };
}

/**
 * Run the local verification gate for `filesTouched` inside `projectPath`.
 *
 * Returns `{ passed, summary, steps }`; `passed` is true only when at least one
 * check executed and every check passed (skips do not block).
 */
export function runLocalVerification(
  projectPath: string | undefined,
  filesTouched: readonly string[],
): LocalVerificationResult {
  // Without a real directory there is no containment boundary: fail closed.
  const projectRoot = resolveCanonicalProjectRoot(projectPath);
  if (projectRoot === null) {
    return failedRootResult(
      typeof projectPath === "string" && projectPath.trim().length > 0
        ? `Invalid project root (not an existing directory): ${projectPath}`
        : "Project root is required to verify touched files",
    );
  }

  // Containment runs before the test-file filter so a traversal / absolute /
  // symlinked path can never be silently dropped as "not a test file".
  for (const file of filesTouched) {
    if (safeResolveWithinProject(projectRoot, file, { allowAbsolute: true }) === null) {
      return unsafePathResult(typeof file === "string" ? file.trim() : String(file));
    }
  }

  const steps: LocalVerificationStep[] = [];

  const tsconfig = join(projectRoot, "tsconfig.json");
  if (existsSync(tsconfig)) {
    const result = Bun.spawnSync(["bunx", "tsc", "--noEmit"], {
      cwd: projectRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    steps.push({
      name: "typecheck",
      command: "bunx tsc --noEmit",
      passed: result.exitCode === 0,
      exitCode: result.exitCode,
      ...(result.exitCode === 0 ? {} : capture(result)),
    });
  } else {
    steps.push({ name: "typecheck", passed: true, skipped: true, skipReason: "No tsconfig.json" });
  }

  // Container paths are already validated; resolve again here so the executed
  // argument is the absolute contained path (not `${projectPath}/${file}`).
  const testFiles = new Set<string>();
  for (const file of filesTouched) {
    if (!file.includes(".test.") && !file.includes(".spec.")) continue;
    const safe = safeResolveWithinProject(projectRoot, file, { allowAbsolute: true });
    if (safe !== null) testFiles.add(safe);
  }
  if (testFiles.size > 0) {
    const targets = [...testFiles];
    const result = Bun.spawnSync(["bun", "test", ...targets], {
      cwd: projectRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    steps.push({
      name: "tests",
      command: `bun test ${targets.join(" ")}`,
      passed: result.exitCode === 0,
      exitCode: result.exitCode,
      ...(result.exitCode === 0 ? {} : capture(result)),
    });
  } else {
    steps.push({ name: "tests", passed: true, skipped: true, skipReason: "No test files" });
  }

  const hasExecutedCheck = steps.some((step) => step.skipped !== true);
  const passed = hasExecutedCheck && steps.every((step) => step.passed);
  return {
    passed,
    summary: passed
      ? "Local verification passed"
      : hasExecutedCheck
        ? "Local verification failed"
        : "No local verification checks were executed",
    steps,
  };
}
