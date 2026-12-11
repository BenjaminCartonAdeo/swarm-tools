/**
 * Swarm Review — shared types and schemas
 */
import { z } from "zod";

/**
 * Review issue - a specific problem found during review
 */
export interface ReviewIssue {
  file: string;
  line?: number;
  issue: string;
  suggestion?: string;
}

export const ReviewIssueSchema = z.object({
  file: z.string(),
  line: z.number().optional(),
  issue: z.string(),
  suggestion: z.string().optional(),
});

/**
 * Review result - the outcome of a review
 */
export interface ReviewResult {
  status: "approved" | "needs_changes";
  summary?: string;
  issues?: ReviewIssue[];
  remaining_attempts?: number;
}

export const ReviewResultSchema = z
  .object({
    status: z.enum(["approved", "needs_changes"]),
    summary: z.string().optional(),
    issues: z.array(ReviewIssueSchema).optional(),
    remaining_attempts: z.number().optional(),
  })
  .refine(
    (data) => {
      // If status is needs_changes, issues must be provided
      if (data.status === "needs_changes") {
        return data.issues && data.issues.length > 0;
      }
      return true;
    },
    {
      message: "issues array is required when status is 'needs_changes'",
    }
  );

/**
 * Dependency info for review context
 */
export interface DependencyInfo {
  id: string;
  title: string;
  summary?: string;
}

/**
 * Downstream task info
 */
export interface DownstreamTask {
  id: string;
  title: string;
}

/**
 * Review prompt context
 */
export interface ReviewPromptContext {
  epic_id: string;
  epic_title: string;
  epic_description?: string;
  task_id: string;
  task_title: string;
  task_description?: string;
  files_touched: string[];
  diff: string;
  completed_dependencies?: DependencyInfo[];
  downstream_tasks?: DownstreamTask[];
}

/**
 * Review status for a task
 */
export interface TaskReviewStatus {
  reviewed: boolean;
  approved: boolean;
  attempt_count: number;
  remaining_attempts: number;
}
