/**
 * Swarm-Aware Compaction Hook
 *
 * Provides context preservation during OpenCode session compaction.
 * When context is compacted, this hook injects instructions for the summarizer
 * to preserve swarm coordination state and enable seamless resumption.
 *
 * ## Philosophy: Err on the Side of Continuation
 *
 * It's better to inject swarm context unnecessarily than to lose an active swarm.
 * The cost of a false positive (extra context) is low.
 * The cost of a false negative (lost swarm) is high - wasted work, confused agents.
 *
 * Hook signature (from @opencode-ai/plugin):
 * ```typescript
 * "experimental.session.compacting"?: (
 *   input: { sessionID: string },
 *   output: { context: string[] }
 * ) => Promise<void>
 * ```
 *
 * This file is a barrel: the implementation lives in `./compaction/`, split by
 * phase (prompts, session scanning, detection, confidence, context building,
 * injection, hook wiring). Every symbol that was exported here stays exported.
 *
 * @example
 * ```typescript
 * import { SWARM_COMPACTION_CONTEXT, createCompactionHook } from "opencode-swarm-plugin";
 *
 * const hooks: Hooks = {
 *   "experimental.session.compacting": createCompactionHook(),
 * };
 * ```
 */

// Prompt text
export {
  SWARM_COMPACTION_CONTEXT,
  SWARM_DETECTION_FALLBACK,
} from "./compaction/prompts.js";

// Session scanning
export {
  scanSessionMessages,
  type ScannedSwarmState,
  type OpencodeClient,
} from "./compaction/scan.js";

// Hook wiring
export {
  createCompactionHook,
  type CompactionHookOptions,
} from "./compaction/hook.js";
