/**
 * Swarm Insights Data Layer
 *
 * Aggregates insights from swarm coordination for prompt injection.
 * Provides concise, context-efficient summaries for coordinators and workers.
 *
 * Data sources:
 * - Event store (subtask_outcome, eval_finalized)
 * - Semantic memory (file-specific learnings)
 * - Anti-pattern registry
 *
 * This file is a barrel: the implementation lives in `./swarm-insights/`,
 * split by query family. Every symbol that was exported here stays exported.
 */

export type {
  StrategyInsight,
  FileInsight,
  FileFailureHistory,
  PatternInsight,
  InsightsBundle,
  FormatOptions,
  RejectionReason,
  RejectionAnalytics,
  ViolationMetric,
  ViolationAnalytics,
  CompactionPromptPreview,
  CompactionAnalytics,
} from "./swarm-insights/types.js";

export { getStrategyInsights } from "./swarm-insights/strategy.js";
export {
  getFileInsights,
  getFileGotchas,
  getFileFailureHistory,
  getRejectionAnalytics,
} from "./swarm-insights/files.js";
export {
  getPatternInsights,
  trackCoordinatorViolation,
  getViolationAnalytics,
  getCompactionAnalytics,
} from "./swarm-insights/agents.js";
export { formatInsightsForPrompt, formatFileHistoryWarnings } from "./swarm-insights/format.js";
export { getCachedInsights, clearInsightsCache } from "./swarm-insights/cache.js";
