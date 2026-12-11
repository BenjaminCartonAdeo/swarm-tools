/**
 * Swarm Decompose Module - Task decomposition and validation
 *
 * Handles breaking tasks into parallelizable subtasks with file assignments,
 * validates decomposition structure, and detects conflicts.
 *
 * Key responsibilities:
 * - Decomposition prompt generation
 * - CellTree validation
 * - File conflict detection
 * - Instruction conflict detection
 * - Delegation to planner subagents
 *
 * This file is a barrel: the implementation lives in `./swarm-decompose/`,
 * split by strategy/dispatch concern. Every symbol that was exported here
 * stays exported.
 */

export type { InstructionConflict } from "./swarm-decompose/conflicts.js";
export {
  detectInstructionConflicts,
  detectFileConflicts,
} from "./swarm-decompose/conflicts.js";
export {
  swarm_decompose,
  swarm_validate_decomposition,
  swarm_delegate_planning,
} from "./swarm-decompose/tools.js";
export { SwarmError, DecompositionError } from "./swarm-decompose/errors.js";
export { swarm_plan_interactive } from "./swarm-decompose/planning.js";

import {
  swarm_decompose,
  swarm_validate_decomposition,
  swarm_delegate_planning,
} from "./swarm-decompose/tools.js";
import { swarm_plan_interactive } from "./swarm-decompose/planning.js";

export const decomposeTools = {
  swarm_decompose,
  swarm_validate_decomposition,
  swarm_delegate_planning,
  swarm_plan_interactive,
};
