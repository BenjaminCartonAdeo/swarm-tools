/**
 * Swarm Prompts Module - Prompt templates and generation
 *
 * Provides all prompt templates used for swarm coordination:
 * - Decomposition prompts (basic and strategy-specific)
 * - Subtask agent prompts (V1 and V2)
 * - Evaluation prompts
 *
 * Key responsibilities:
 * - Prompt template definitions
 * - Prompt formatting/generation tools
 * - Template parameter substitution
 *
 * This file is a barrel: the implementation lives in `./swarm-prompts/`,
 * split by prompt family. Every symbol that was exported here stays exported.
 */

export * from "./swarm-prompts/decomposition.js";
export * from "./swarm-prompts/worker.js";
export * from "./swarm-prompts/coordinator.js";
export * from "./swarm-prompts/review.js";
export * from "./swarm-prompts/insights.js";
export * from "./swarm-prompts/tools.js";
