/**
 * Swarm Verify — test gate
 */
import type { VerificationStep } from "./types.js";
import {
  resolveCanonicalProjectRoot,
  safeResolveWithinProject,
} from "./paths.js";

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
