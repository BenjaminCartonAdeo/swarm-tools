/**
 * Swarm Verify Module - Verification gate for worker completions
 *
 * Handles verification logic for swarm workers:
 * - Typecheck verification (tsc --noEmit)
 * - Test verification for touched files
 * - Verification gate orchestration
 *
 * Implements the Gate Function (IDENTIFY → RUN → READ → VERIFY → CLAIM)
 * from the superpowers pattern.
 *
 * @module swarm-verify
 */

import { tool } from "@opencode-ai/plugin";
import { resolve, sep, dirname, join, isAbsolute } from "node:path";
import { existsSync, realpathSync, statSync } from "node:fs";

// ============================================================================
// Types
// ============================================================================

/**
 * Verification Gate result - tracks each verification step
 *
 * Based on the Gate Function from superpowers:
 * 1. IDENTIFY: What command proves this claim?
 * 2. RUN: Execute the FULL command (fresh, complete)
 * 3. READ: Full output, check exit code, count failures
 * 4. VERIFY: Does output confirm the claim?
 * 5. ONLY THEN: Make the claim
 */
export interface VerificationStep {
  name: string;
  command: string;
  passed: boolean;
  exitCode: number;
  output?: string;
  error?: string;
  skipped?: boolean;
  skipReason?: string;
}

export interface VerificationGateResult {
  passed: boolean;
  steps: VerificationStep[];
  summary: string;
  blockers: string[];
}

// ============================================================================
// Verification Functions
// ============================================================================

/**
 * Run typecheck verification
 *
 * Attempts to run TypeScript type checking on the project.
 * Falls back gracefully if tsc is not available.
 */
/**
 * Resolve and validate a canonical project root.
 *
 * Returns the real (symlink-resolved) path to an existing directory, or null
 * when no root was supplied, it does not exist, or it is not a directory.
 * Verification must fail closed when this returns null: without a real
 * directory there is no containment boundary.
 */
export function resolveCanonicalProjectRoot(projectPath?: string): string | null {
  if (typeof projectPath !== "string" || projectPath.trim().length === 0) return null;
  try {
    const real = realpathSync(projectPath.trim());
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the project root verification is allowed to touch.
 *
 * The session working directory (`baseDir`, default `process.cwd()`) is the
 * containment boundary. A caller-supplied path may only NARROW the boundary to
 * a descendant directory; it can never widen it (e.g. "/" or another repo).
 * Returns null when the boundary or the request is not a real directory, or
 * when the request escapes the boundary.
 */
export function resolveVerificationRoot(
  requestedPath?: string,
  baseDir: string = process.cwd(),
): string | null {
  const base = resolveCanonicalProjectRoot(baseDir);
  if (!base) return null;
  if (typeof requestedPath !== "string" || requestedPath.trim().length === 0) return base;
  const requested = resolveCanonicalProjectRoot(requestedPath.trim());
  if (!requested) return null;
  if (requested !== base && !requested.startsWith(base + sep)) return null;
  return requested;
}

/**
 * Resolve a relative file path against the project root, rejecting paths that
 * escape the root (absolute, traversal, or symlink escapes). Returns the
 * absolute, real path or null when the path is unsafe.
 */
export function safeResolveWithinProject(projectPath: string, relativePath: string): string | null {
  if (typeof relativePath !== "string" || relativePath.trim().length === 0) return null;
  const trimmed = relativePath.trim();
  if (isAbsolute(trimmed)) return null;
  const base = resolveCanonicalProjectRoot(projectPath);
  if (!base) return null;
  const abs = resolve(base, trimmed);
  if (abs !== base && !abs.startsWith(base + sep)) return null;
  // Symlink escape check (best-effort; non-existent files keep lexical result).
  try {
    const real = realpathSync(abs);
    if (real !== base && !real.startsWith(base + sep)) return null;
  } catch {
    // File may not exist yet - lexical containment above is sufficient.
  }
  return abs;
}

/**
 * Find the nearest directory containing a tsconfig.json for a given file,
 * walking up from the file's directory but never above the project root.
 */
export function findNearestTsconfigDir(projectPath: string, relativeFile: string): string | null {
  const abs = safeResolveWithinProject(projectPath, relativeFile);
  if (!abs) return null;
  const base = resolveCanonicalProjectRoot(projectPath);
  if (!base) return null;
  let dir = dirname(abs);
  while (true) {
    if (existsSync(join(dir, "tsconfig.json"))) return dir;
    if (dir === base) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    if (!parent.startsWith(base)) break;
    if (parent === base) {
      // Check project root itself before stopping.
      dir = parent;
      if (existsSync(join(dir, "tsconfig.json"))) return dir;
      break;
    }
    dir = parent;
  }
  // Final check at project root.
  if (existsSync(join(base, "tsconfig.json"))) return base;
  return null;
}

export async function runTypecheckVerification(
  projectPath?: string,
  filesTouched: string[] = [],
): Promise<VerificationStep> {
  const step: VerificationStep = {
    name: "typecheck",
    command: "tsc --noEmit",
    passed: false,
    exitCode: -1,
  };

  // Fail closed when a project root was supplied but is not a real directory.
  if (projectPath && !resolveCanonicalProjectRoot(projectPath)) {
    step.passed = false;
    step.exitCode = 1;
    step.error = `Invalid project root (not an existing directory): ${projectPath}`;
    return step;
  }

  // Determine the directories that own a tsconfig.json. Prefer the project root
  // when it has one; otherwise discover the nearest tsconfig for each touched
  // file so verification actually runs for nested packages (e.g. packages/swarmx)
  // instead of being silently skipped.
  const dirs = new Set<string>();
  if (projectPath) {
    const rootTsconfig = join(projectPath, "tsconfig.json");
    if (existsSync(rootTsconfig)) {
      dirs.add(projectPath);
    }
    for (const file of filesTouched) {
      const dir = findNearestTsconfigDir(projectPath, file);
      if (dir) dirs.add(dir);
    }
  } else {
    if (existsSync("tsconfig.json")) dirs.add(".");
  }

  if (dirs.size === 0) {
    step.skipped = true;
    step.skipReason = "No tsconfig.json found";
    step.passed = true; // Don't block if no TypeScript
    return step;
  }

  // Containment check: reject if any touched file escaped the project root.
  if (projectPath) {
    for (const file of filesTouched) {
      if (safeResolveWithinProject(projectPath, file) === null) {
        step.skipped = false;
        step.passed = false;
        step.exitCode = 1;
        step.error = `Unsafe path escapes project root: ${file}`;
        return step;
      }
    }
  }

  try {
    let overallExit = 0;
    let lastStderr = "";
    let lastStdout = "";
    const ranDirs: string[] = [];
    for (const dir of dirs) {
      const result = await Bun.$`tsc --noEmit`.cwd(dir).quiet().nothrow();
      ranDirs.push(dir);
      if (result.exitCode !== 0) {
        overallExit = result.exitCode;
        lastStderr = result.stderr.toString().slice(0, 1000);
        lastStdout = result.stdout.toString().slice(0, 1000);
        break;
      }
    }
    step.command = `tsc --noEmit (in ${ranDirs.join(", ")})`;
    step.exitCode = overallExit;
    step.passed = overallExit === 0;
    if (!step.passed) {
      step.error = lastStderr;
      step.output = lastStdout;
    }
  } catch (error) {
    step.skipped = true;
    step.skipReason = `tsc not available: ${error instanceof Error ? error.message : String(error)}`;
    step.passed = true; // Don't block if tsc unavailable
  }

  return step;
}

/**
 * Run test verification for specific files
 *
 * Attempts to find and run tests related to the touched files.
 * Uses common test patterns (*.test.ts, *.spec.ts, __tests__/).
 */
export async function runTestVerification(
  filesTouched: string[],
  projectPath?: string,
): Promise<VerificationStep> {
  const step: VerificationStep = {
    name: "tests",
    command: "bun test <related-files>",
    passed: false,
    exitCode: -1,
  };

  if (filesTouched.length === 0) {
    step.skipped = true;
    step.skipReason = "No files touched";
    step.passed = true;
    return step;
  }

  // A canonical project root is mandatory: without it there is no containment
  // boundary and arbitrary (possibly out-of-repo) test paths could be executed.
  const projectRoot = resolveCanonicalProjectRoot(projectPath);
  if (!projectRoot) {
    step.skipped = false;
    step.passed = false;
    step.exitCode = 1;
    step.error = projectPath
      ? `Invalid project root (not an existing directory): ${projectPath}`
      : "Project root is required to verify touched files";
    return step;
  }

  // Find test files related to touched files
  const testPatterns: string[] = [];
  for (const file of filesTouched) {
    // Skip if already a test file
    if (file.includes(".test.") || file.includes(".spec.")) {
      testPatterns.push(file);
      continue;
    }

    // Look for corresponding test file
    const baseName = file.replace(/\.(ts|tsx|js|jsx)$/, "");
    testPatterns.push(`${baseName}.test.ts`);
    testPatterns.push(`${baseName}.test.tsx`);
    testPatterns.push(`${baseName}.spec.ts`);
  }

  // Containment: reject unsafe paths.
  for (const file of filesTouched) {
    if (safeResolveWithinProject(projectRoot, file) === null) {
      step.skipped = false;
      step.passed = false;
      step.exitCode = 1;
      step.error = `Unsafe path escapes project root: ${file}`;
      return step;
    }
  }

  // Check if any test files exist
  const existingTests: string[] = [];
  for (const pattern of testPatterns) {
    try {
      // Normalize and contain the resolved path.
      const safe = safeResolveWithinProject(projectRoot, pattern);
      if (!safe) continue;
      const resolved = safe;
      const exists = await Bun.file(resolved).exists();
      if (exists) {
        existingTests.push(resolved);
      }
    } catch {
      // File doesn't exist, skip
    }
  }

  if (existingTests.length === 0) {
    step.skipped = true;
    step.skipReason = "No related test files found";
    step.passed = true;
    return step;
  }

  try {
    step.command = `bun test ${existingTests.join(" ")}`;
    const command = Bun.$`bun test ${existingTests}`;
    const result = await command.cwd(projectRoot).quiet().nothrow();
    step.exitCode = result.exitCode;
    step.passed = result.exitCode === 0;

    if (!step.passed) {
      step.error = result.stderr.toString().slice(0, 1000);
      step.output = result.stdout.toString().slice(0, 1000);
    }
  } catch (error) {
    step.skipped = true;
    step.skipReason = `Test runner failed: ${error instanceof Error ? error.message : String(error)}`;
    step.passed = true; // Don't block if test runner unavailable
  }

  return step;
}

/**
 * Run the full Verification Gate
 *
 * Implements the Gate Function (IDENTIFY → RUN → READ → VERIFY → CLAIM):
 * 1. Typecheck
 * 2. Tests for touched files
 *
 * NOTE: Bug scanning was removed in v0.31 - it was slowing down completion
 * without providing proportional value.
 *
 * All steps must pass (or be skipped with valid reason) to proceed.
 */
export async function runVerificationGate(
  filesTouched: string[],
  _skipUbs: boolean = false, // Kept for backward compatibility, now ignored
  projectPath?: string,
): Promise<VerificationGateResult> {
  const steps: VerificationStep[] = [];
  const blockers: string[] = [];

  // A canonical project root is mandatory: without a real directory there is
  // no containment boundary for the paths we are about to check or run.
  const projectRoot = resolveCanonicalProjectRoot(projectPath);
  if (!projectRoot) {
    const reason = projectPath
      ? `Invalid project root (not an existing directory): ${projectPath}`
      : "Project root is required to verify touched files";
    const blockedSteps: VerificationStep[] = [
      { name: "typecheck", command: "tsc --noEmit", passed: false, exitCode: 1, error: reason },
      {
        name: "tests",
        command: "bun test <related-files>",
        passed: false,
        exitCode: 1,
        error: reason,
      },
    ];
    return {
      passed: false,
      steps: blockedSteps,
      summary: "Verification FAILED: 2 checks failed, 0 passed, 0 skipped",
      blockers: [reason, `Tests failed: ${reason}`],
    };
  }

  // Containment: reject unsafe file paths up front.
  for (const file of filesTouched) {
    if (safeResolveWithinProject(projectRoot, file) === null) {
      const step: VerificationStep = {
        name: "typecheck",
        command: "tsc --noEmit",
        passed: false,
        exitCode: 1,
        error: `Unsafe path escapes project root: ${file}`,
      };
      steps.push(step);
      blockers.push(`Unsafe path escapes project root: ${file}`);
      // Still run tests? Fail closed.
      const testStep: VerificationStep = {
        name: "tests",
        command: "bun test <related-files>",
        passed: false,
        exitCode: 1,
        error: `Unsafe path escapes project root: ${file}`,
      };
      steps.push(testStep);
      blockers.push(`Tests failed: ${testStep.error}`);
      const failedCount = 2;
      const passedCount = 0;
      const skippedCount = 0;
      const summary = `Verification FAILED: ${failedCount} checks failed, ${passedCount} passed, ${skippedCount} skipped`;
      return { passed: false, steps, summary, blockers };
    }
  }

  // Step 1: Typecheck
  const typecheckStep = await runTypecheckVerification(projectRoot, filesTouched);
  steps.push(typecheckStep);
  if (!typecheckStep.passed && !typecheckStep.skipped) {
    blockers.push(
      `Typecheck failed: ${typecheckStep.error?.slice(0, 100) || "type errors found"}. Try: Run 'tsc --noEmit' to see full errors, check tsconfig.json configuration, or fix reported type errors in modified files.`,
    );
  }

  // Step 2: Tests
  const testStep = await runTestVerification(filesTouched, projectRoot);
  steps.push(testStep);
  if (!testStep.passed && !testStep.skipped) {
    blockers.push(
      `Tests failed: ${testStep.error?.slice(0, 100) || "test failures"}. Try: Run 'bun test ${testStep.command.split(" ").slice(2).join(" ")}' to see full output, check test assertions, or fix failing tests in modified files.`,
    );
  }

  // Build summary
  const passedCount = steps.filter((s) => s.passed).length;
  const skippedCount = steps.filter((s) => s.skipped).length;
  const failedCount = steps.filter((s) => !s.passed && !s.skipped).length;

  const summary =
    failedCount === 0
      ? `Verification passed: ${passedCount} checks passed, ${skippedCount} skipped`
      : `Verification FAILED: ${failedCount} checks failed, ${passedCount} passed, ${skippedCount} skipped`;

  return {
    passed: failedCount === 0,
    steps,
    summary,
    blockers,
  };
}

// ============================================================================
// MCP Tool
// ============================================================================

/**
 * Run verification gate for a set of files
 *
 * Delegates to the verification worker to run typecheck and tests.
 * Returns structured verification results.
 */
export const swarm_verify = tool({
  description:
    "Run verification gate (typecheck + tests) for files. Returns verification results without blocking. Used by swarm_complete to verify worker output.",
  args: {
    files_touched: tool.schema
      .array(tool.schema.string())
      .describe("Files to verify (typecheck + test discovery)"),
    skip_verification: tool.schema
      .boolean()
      .optional()
      .describe("Skip verification entirely (default: false)"),
     project_path: tool.schema
       .string()
       .optional()
       .describe("Optional subdirectory of the session working directory; cannot widen the containment boundary"),
  },
  async execute(args): Promise<string> {
    try {
      if (args.skip_verification) {
        return JSON.stringify(
          {
            success: true,
            data: {
              passed: true,
              skipped: true,
              reason: "skip_verification=true",
              summary: "Verification skipped by request",
              steps: [],
              blockers: [],
            },
          },
          null,
          2,
        );
      }

      if (!args.files_touched || args.files_touched.length === 0) {
        return JSON.stringify(
          {
            success: true,
            data: {
              passed: true,
              skipped: true,
              reason: "no files_touched provided",
              summary: "No files to verify",
              steps: [],
              blockers: [],
            },
          },
          null,
          2,
        );
      }

      // Canonical root is mandatory: never verify against an unresolved or
      // non-directory path, otherwise the containment boundary is meaningless.
      // Derive the containment boundary from the session working directory, never
      // from a caller-supplied path. A caller may only narrow the boundary to a
      // descendant directory; it can never widen it (e.g. "/" or another repo).
      const projectRoot = resolveVerificationRoot(args.project_path, process.cwd());
      if (!projectRoot) {
        return JSON.stringify(
          {
            success: false,
            error: `Invalid project root (not an existing directory): ${args.project_path ?? process.cwd()}`,
          },
          null,
          2,
        );
      }

      const result = await runVerificationGate(args.files_touched, false, projectRoot);

      return JSON.stringify(
        {
          success: true,
          data: {
            passed: result.passed,
            skipped: false,
            summary: result.summary,
            steps: result.steps.map((s) => ({
              name: s.name,
              command: s.command,
              passed: s.passed,
              exitCode: s.exitCode,
              skipped: s.skipped,
              skipReason: s.skipReason,
              error: s.error?.slice(0, 200), // Truncate for JSON
              output: s.output?.slice(0, 200),
            })),
            blockers: result.blockers,
          },
        },
        null,
        2,
      );
    } catch (error) {
      return JSON.stringify(
        {
          success: false,
          error: `Verification failed: ${error instanceof Error ? error.message : String(error)}`,
        },
        null,
        2,
      );
    }
  },
});

/**
 * Verification tools for plugin registration
 */
export const verificationTools = {
  swarm_verify,
};
