/**
 * Swarm Structured Review Module
 *
 * Provides coordinator-driven review of worker output before completion.
 * The review is epic-aware - it checks if work serves the overall goal
 * and enables downstream tasks.
 *
 * Key features:
 * - Generate review prompts with full epic context
 * - Track review attempts (max 5 before task fails)
 * - Send structured feedback to workers
 * - Gate completion on review approval
 *
 * Credit: Review patterns inspired by https://github.com/nexxeln/opencode-config
 *
 * This file is a barrel: the implementation lives in `./swarm-review/`, split
 * into the review gate, context/diff gathering, verdict/feedback mapping and
 * tool definitions. Every symbol that was exported here stays exported.
 */

// Types & schemas
export type {
  ReviewIssue,
  ReviewResult,
  DependencyInfo,
  DownstreamTask,
  ReviewPromptContext,
} from "./swarm-review/types.js";
export { ReviewIssueSchema, ReviewResultSchema } from "./swarm-review/types.js";

// Prompt generation
export { generateReviewPrompt } from "./swarm-review/prompt.js";

// Review gate (attempt tracking + approval status)
export {
  markReviewApproved,
  isReviewApproved,
  getReviewStatus,
  clearReviewStatus,
  markReviewRejected,
} from "./swarm-review/gate.js";

// Verdict / durable feedback
export { getDurableReviewApproval } from "./swarm-review/feedback.js";

// Tools
export {
  swarm_review,
  swarm_review_feedback,
  swarm_revoke_attempts,
  swarm_reset,
  reviewTools,
} from "./swarm-review/tools.js";
