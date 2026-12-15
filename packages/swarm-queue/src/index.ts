/**
 * swarm-queue - Distributed job queue for multi-agent coordination
 *
 * Built on BullMQ and Redis for reliable job processing.
 */

import type { Job as BullJob } from "bullmq";
import { createSwarmQueue } from "./client";
import { createSwarmWorker } from "./worker";
import type {
  JobData,
  JobResult,
  QueueClient,
  QueueConfig,
  WorkerConfig,
} from "./types";

// ============================================================================
// Type Exports
// ============================================================================

export type {
  JobData,
  JobOptions,
  JobResult,
  QueueClient,
  QueueConfig,
  WorkerConfig,
} from "./types";

/**
 * Legacy job processor signature (receives the BullMQ job only).
 *
 * @deprecated Use {@link SandboxedJobProcessor} with {@link createSwarmWorker}.
 */
export type JobProcessor<T = unknown, R = unknown> = (
  job: BullJob<JobData<T>>
) => Promise<JobResult<R>>;

/**
 * Legacy worker facade returned by {@link createWorker}.
 *
 * @deprecated Use {@link SwarmWorker} with {@link createSwarmWorker}.
 */
export interface WorkerClient {
  /** Start processing jobs. */
  start(): Promise<void>;
  /** Stop processing jobs. */
  stop(): Promise<void>;
  /** Close worker connection. */
  close(): Promise<void>;
}

// ============================================================================
// SwarmQueue Client (enhanced wrapper)
// ============================================================================

export { SwarmQueue, createSwarmQueue } from "./client";

// ============================================================================
// SwarmWorker with Sandboxing
// ============================================================================

export {
  SwarmWorker,
  createSwarmWorker,
  type SwarmWorkerConfig,
  type SandboxedJobProcessor,
} from "./worker";

export {
  runSandboxed,
  DEFAULT_SANDBOX_CONFIG,
  type SandboxConfig,
  type SandboxResult,
} from "./sandbox";

// ============================================================================
// Deprecated Compatibility Wrappers
// ============================================================================

/**
 * Create a queue client for adding and managing jobs.
 *
 * @deprecated Use {@link createSwarmQueue} instead.
 */
export async function createQueue(config: QueueConfig): Promise<QueueClient> {
  return createSwarmQueue(config);
}

/**
 * Create a worker client for processing jobs.
 *
 * @deprecated Use {@link createSwarmWorker} instead.
 */
export async function createWorker<T = unknown, R = unknown>(
  config: WorkerConfig,
  processor: JobProcessor<T, R>
): Promise<WorkerClient> {
  const worker = createSwarmWorker<T, R>(config, (job) => processor(job));

  return {
    start: () => worker.start(),
    stop: () => worker.pause(),
    close: () => worker.close(),
  };
}

/**
 * Create a simple success result.
 *
 * @deprecated Return a {@link JobResult} object directly.
 */
export function success<T = unknown>(
  data: T,
  metadata?: Record<string, unknown>
): JobResult<T> {
  return { success: true, data, metadata };
}

/**
 * Create a simple failure result.
 *
 * @deprecated Return a {@link JobResult} object directly.
 */
export function failure(
  error: string,
  metadata?: Record<string, unknown>
): JobResult<never> {
  return { success: false, error, metadata };
}
