/**
 * Swarm Verify — gate orchestration
 */
import type { VerificationGateResult, VerificationStep } from "./types.js";
import { resolveCanonicalProjectRoot, safeResolveWithinProject } from "./paths.js";
import { runTypecheckVerification } from "./typecheck.js";
import { runTestVerification } from "./tests.js";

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
