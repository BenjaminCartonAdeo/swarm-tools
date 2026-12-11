/**
 * swarm-queue - Distributed job queue for multi-agent coordination
 *
 * Built on BullMQ and Redis for reliable job processing.
 */

// ============================================================================
// Type Exports
// ============================================================================

export type {
  JobData,
  JobOptions,
  JobProcessor,
  JobResult,
  QueueClient,
  QueueConfig,
  WorkerClient,
  WorkerConfig,
} from "./types";

// ============================================================================
// Event System
// ============================================================================

export type {
  QueueEvent,
  QueueEventType,
  QueueEventHandler,
  QueueEventEmitter,
  BaseQueueEvent,
  JobSubmittedEvent,
  JobStartedEvent,
  JobCompletedEvent,
  JobFailedEvent,
  JobProgressEvent,
  JobStalledEvent,
} from "./events";

export { createQueueEvent, isQueueEventType } from "./events";

// ============================================================================
// Notifications
// ============================================================================

export type {
  NotificationTarget,
  QueueNotifierConfig,
} from "./notifications";

export { QueueNotifier, createQueueNotifier } from "./notifications";

// ============================================================================
// SwarmQueue Client (enhanced wrapper)
// ============================================================================

export { SwarmQueue, createSwarmQueue } from "./client";
export { createConnection, closeConnection } from "./connection";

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
