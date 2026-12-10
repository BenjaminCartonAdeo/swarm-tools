/**
 * Swarm Verify — typecheck gate
 */
import { join } from "node:path";
import { existsSync } from "node:fs";
import type { VerificationStep } from "./types.js";
import {
  findNearestTsconfigDir,
  resolveCanonicalProjectRoot,
  safeResolveWithinProject,
} from "./paths.js";

/**
 * Run typecheck verification
 *
 * Attempts to run TypeScript type checking on the project.
 * Falls back gracefully if tsc is not available.
 */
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
