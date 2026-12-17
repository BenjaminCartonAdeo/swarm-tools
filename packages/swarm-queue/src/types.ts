/**
 * Core type definitions for swarm-queue
 * Based on BullMQ types with swarm-specific extensions
 */

import type {
  Job as BullJob,
  JobsOptions,
  QueueOptions,
  WorkerOptions,
} from "bullmq";

/**
 * Job data payload - generic to support different job types
 */
export interface JobData<T = unknown> {
  type: string;
  payload: T;
  metadata?: Record<string, unknown>;
}

/**
 * Job result payload - returned when job completes
 */
export interface JobResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Job options - BullMQ's JobsOptions, unmodified.
 *
 * Job IDs default to nanoid when not provided (see SwarmQueue.addJob).
 */
export type JobOptions = JobsOptions;

/**
 * Redis connection options (passed to ioredis)
 */
interface QueueConnectionOptions {
  host?: string;
  port?: number;
  password?: string;
  db?: number;
}

/**
 * Queue configuration - BullMQ QueueOptions plus name/connection
 */
export type QueueConfig = Omit<QueueOptions, "connection"> & {
  /** Queue name */
  name: string;
  /** Redis connection options */
  connection?: QueueConnectionOptions;
};

/**
 * Worker configuration - BullMQ WorkerOptions plus queueName/connection
 */
export type WorkerConfig = Omit<WorkerOptions, "connection"> & {
  /** Queue name to process */
  queueName: string;
  /** Redis connection options */
  connection?: QueueConnectionOptions;
};

/**
 * Queue client interface - facade for BullMQ Queue
 */
export interface QueueClient {
  /**
   * Add a job to the queue
   */
  addJob<T = unknown>(
    type: string,
    payload: T,
    options?: JobOptions
  ): Promise<string>;

  /**
   * Get job by ID
   */
  getJob(jobId: string): Promise<BullJob | undefined>;

  /**
   * Remove job by ID
   */
  removeJob(jobId: string): Promise<void>;

  /**
   * Get queue metrics
   */
  getMetrics(): Promise<{
    waiting: number;
    active: number;
    completed: number;
    failed: number;
    delayed: number;
  }>;

  /**
   * Close queue connection
   */
  close(): Promise<void>;
}
