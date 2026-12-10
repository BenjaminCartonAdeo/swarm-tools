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
 * This file is a barrel: the implementation lives in `./swarm-verify/`, split
 * by gate family (paths, typecheck, tests, orchestration, tool). Every symbol
 * that was exported here stays exported.
 *
 * @module swarm-verify
 */

// Types
export type { VerificationStep, VerificationGateResult } from "./swarm-verify/types.js";

// Path containment
export {
  resolveCanonicalProjectRoot,
  resolveVerificationRoot,
  safeResolveWithinProject,
  findNearestTsconfigDir,
} from "./swarm-verify/paths.js";

// Gate families
export { runTypecheckVerification } from "./swarm-verify/typecheck.js";
export { runTestVerification } from "./swarm-verify/tests.js";
export { runVerificationGate } from "./swarm-verify/gate.js";

// Tool
export { swarm_verify, verificationTools } from "./swarm-verify/tool.js";
