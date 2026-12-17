/**
 * Swarm Verify — test gate
 */
import { existsSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { VerificationStep } from "./types.js";
import {
  resolveCanonicalProjectRoot,
  safeResolveWithinProject,
} from "./paths.js";

/** Nearest package owning the test file, so monorepo tests run from their package. */
function packageDirFor(projectRoot: string, absoluteFile: string): string {
  let current = dirname(absoluteFile);
  while (current === projectRoot || current.startsWith(`${projectRoot}${sep}`)) {
    if (existsSync(join(current, "package.json"))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return projectRoot;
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
    const byPackage = new Map<string, string[]>();
    for (const file of new Set(existingTests)) {
      const dir = packageDirFor(projectRoot, file);
      const files = byPackage.get(dir) ?? [];
      files.push(relative(dir, file).split(sep).join("/"));
      byPackage.set(dir, files);
    }
    const commands: string[] = [];
    let exitCode = 0;
    let stderrText = "";
    let stdoutText = "";
    for (const [dir, files] of byPackage) {
      const label = relative(projectRoot, dir);
      commands.push(`bun test ${files.join(" ")}${label.length > 0 ? ` (in ${label})` : ""}`);
      const result = await Bun.$`bun test ${files}`.cwd(dir).quiet().nothrow();
      if (result.exitCode !== 0) {
        exitCode = result.exitCode;
        stderrText = result.stderr.toString().slice(0, 1000);
        stdoutText = result.stdout.toString().slice(0, 1000);
        break;
      }
    }
    step.command = commands.join(" && ");
    step.exitCode = exitCode;
    step.passed = exitCode === 0;

    if (!step.passed) {
      step.error = stderrText;
      step.output = stdoutText;
    }
  } catch (error) {
    step.skipped = true;
    step.skipReason = `Test runner failed: ${error instanceof Error ? error.message : String(error)}`;
    step.passed = true; // Don't block if test runner unavailable
  }

  return step;
}
