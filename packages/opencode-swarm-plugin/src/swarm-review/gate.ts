/**
 * Swarm Review — review gate
 *
 * In-memory attempt counting and approval status per task.
 */
import type { TaskReviewStatus } from "./types.js";

/**
 * In-memory tracking of review attempts per task
 * Key: task_id, Value: attempt count
 */
const reviewAttempts = new Map<string, number>();

const MAX_REVIEW_ATTEMPTS = 3;

/**
 * Get current attempt count for a task
 */
function getAttemptCount(taskId: string): number {
  return reviewAttempts.get(taskId) || 0;
}

/**
 * Increment attempt count for a task
 * @returns New attempt count
 */
function incrementAttempt(taskId: string): number {
  const current = getAttemptCount(taskId);
  const newCount = current + 1;
  reviewAttempts.set(taskId, newCount);
  return newCount;
}

/**
 * Clear attempt count (on success or task reset)
 */
function clearAttempts(taskId: string): void {
  reviewAttempts.delete(taskId);
}

/**
 * Clear every task's attempt count (mission reset)
 */
function clearAllAttempts(): void {
  reviewAttempts.clear();
}

/**
 * Get remaining attempts
 */
function getRemainingAttempts(taskId: string): number {
  return MAX_REVIEW_ATTEMPTS - getAttemptCount(taskId);
}

/**
 * In-memory tracking of review status per task
 */
const reviewStatus = new Map<string, { approved: boolean; timestamp: number }>();

/**
 * Mark a task as reviewed and approved
 */
export function markReviewApproved(taskId: string): void {
  reviewStatus.set(taskId, { approved: true, timestamp: Date.now() });
  clearAttempts(taskId);
}

/**
 * Check if a task has been approved
 */
export function isReviewApproved(taskId: string): boolean {
  const status = reviewStatus.get(taskId);
  return status?.approved ?? false;
}

/**
 * Get review status for a task
 */
export function getReviewStatus(taskId: string): TaskReviewStatus {
  const status = reviewStatus.get(taskId);
  return {
    reviewed: status !== undefined,
    approved: status?.approved ?? false,
    attempt_count: getAttemptCount(taskId),
    remaining_attempts: getRemainingAttempts(taskId),
  };
}

/**
 * Clear review status (for testing or reset)
 */
export function clearReviewStatus(taskId: string): void {
  reviewStatus.delete(taskId);
  clearAttempts(taskId);
}

/**
 * Mark a task as reviewed but not approved (for testing)
 */
export function markReviewRejected(taskId: string): void {
  reviewStatus.set(taskId, { approved: false, timestamp: Date.now() });
}

export {
  MAX_REVIEW_ATTEMPTS,
  getAttemptCount,
  incrementAttempt,
  clearAttempts,
  clearAllAttempts,
  getRemainingAttempts,
};
