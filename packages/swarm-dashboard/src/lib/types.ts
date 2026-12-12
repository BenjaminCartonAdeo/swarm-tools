/**
 * Types for Swarm Mail SSE events and dashboard view models.
 *
 * Event payload types are re-exported from `swarm-mail` — the single source of
 * truth for the Zod event schemas (`swarm-mail/src/streams/events.ts`). The
 * re-exports are type-only, so the browser bundle never pulls in swarm-mail's
 * runtime (libSQL) code.
 *
 * Payloads that have genuinely diverged from the canonical schemas, plus
 * dashboard-only view models, are declared locally below. See
 * `.superpowers/sdd/2026-12-11-swarm-coordination-fixes/oe4-dashboard.md` for
 * the divergence list.
 */

// ============================================================================
// Canonical swarm-mail event types (type-only re-exports)
// ============================================================================

export type {
  AgentActiveEvent,
  CassIndexedEvent,
  CassSearchedEvent,
  CassViewedEvent,
  CheckpointCreatedEvent,
  CompactionTriggeredEvent,
  ContextCompactedEvent,
  ContextInjectedEvent,
  DecisionRecordedEvent,
  DecompositionGeneratedEvent,
  EpicCreatedEvent,
  FileConflictEvent,
  FileReleasedEvent,
  HiveSyncedEvent,
  MemoryDeletedEvent,
  MemoryFoundEvent,
  MemoryStoredEvent,
  MemoryUpdatedEvent,
  MemoryValidatedEvent,
  MessageAckedEvent,
  MessageReadEvent,
  ReviewCompletedEvent,
  ReviewStartedEvent,
  SkillCreatedEvent,
  SkillLoadedEvent,
  SwarmCheckpointedEvent,
  SwarmCompletedEvent,
  SwarmDetectedEvent,
  SwarmRecoveredEvent,
  SwarmStartedEvent,
  TaskBlockedEvent,
  TaskProgressEvent,
  TaskStartedEvent,
  ThreadActivityEvent,
  ThreadCreatedEvent,
  WorkerCompletedEvent,
  WorkerSpawnedEvent,
} from "swarm-mail";

import type {
  AgentActiveEvent,
  CassIndexedEvent,
  CassSearchedEvent,
  CassViewedEvent,
  CheckpointCreatedEvent,
  CompactionTriggeredEvent,
  ContextCompactedEvent,
  ContextInjectedEvent,
  DecisionRecordedEvent,
  DecompositionGeneratedEvent,
  EpicCreatedEvent,
  FileConflictEvent,
  FileReleasedEvent,
  HiveSyncedEvent,
  MemoryDeletedEvent,
  MemoryFoundEvent,
  MemoryStoredEvent,
  MemoryUpdatedEvent,
  MemoryValidatedEvent,
  MessageAckedEvent,
  MessageReadEvent,
  ReviewCompletedEvent,
  ReviewStartedEvent,
  SkillCreatedEvent,
  SkillLoadedEvent,
  SwarmCheckpointedEvent,
  SwarmCompletedEvent,
  SwarmDetectedEvent,
  SwarmRecoveredEvent,
  SwarmStartedEvent,
  TaskBlockedEvent,
  TaskProgressEvent,
  TaskStartedEvent,
  ThreadActivityEvent,
  ThreadCreatedEvent,
  WorkerCompletedEvent,
  WorkerSpawnedEvent,
} from "swarm-mail";

// ============================================================================
// Dashboard-narrowed base event
// ============================================================================

/**
 * Base fields the dashboard consumes. Deliberately narrower than
 * `BaseEventSchema` (which also carries `operation_id`).
 */
export interface BaseEvent {
  id?: number;
  type: string;
  project_key: string;
  timestamp: number;
  sequence?: number;
}

// ============================================================================
// Event payloads that diverge from the canonical swarm-mail schemas
// ============================================================================

/**
 * Diverged: swarm-mail applies `.default()` to `program`/`model`, so they are
 * required in the inferred output type. The dashboard accepts payloads that
 * predate those defaults.
 */
export interface AgentRegisteredEvent extends BaseEvent {
  type: "agent_registered";
  agent_name: string;
  program?: string;
  model?: string;
  task_description?: string;
}

/**
 * Diverged: swarm-mail applies `.default()` to `importance`/`ack_required`
 * (required output) and carries optional thread-enrichment fields the
 * dashboard does not consume.
 */
export interface MessageSentEvent extends BaseEvent {
  type: "message_sent";
  message_id?: number;
  from_agent: string;
  to_agents: string[];
  subject: string;
  body: string;
  thread_id?: string;
  importance?: "low" | "normal" | "high" | "urgent";
  ack_required?: boolean;
}

/**
 * Diverged: swarm-mail applies `.default()` to `exclusive`/`ttl_seconds`
 * (required output).
 */
export interface FileReservedEvent extends BaseEvent {
  type: "file_reserved";
  reservation_id?: number;
  agent_name: string;
  paths: string[];
  reason?: string;
  exclusive?: boolean;
  ttl_seconds?: number;
  expires_at: number;
  lock_holder_ids?: string[];
}

/**
 * Diverged: swarm-mail applies `.default()` to `success` (required output).
 */
export interface TaskCompletedEvent extends BaseEvent {
  type: "task_completed";
  agent_name: string;
  bead_id: string;
  summary: string;
  files_touched?: string[];
  success?: boolean;
}

/**
 * Diverged: swarm-mail applies `.default()` to `error_count`/`retry_count`
 * (required output) and carries an optional `commit` object.
 */
export interface SubtaskOutcomeEvent extends BaseEvent {
  type: "subtask_outcome";
  epic_id: string;
  bead_id: string;
  planned_files: string[];
  actual_files: string[];
  duration_ms: number;
  error_count?: number;
  retry_count?: number;
  success: boolean;
  scope_violation?: boolean;
  violation_files?: string[];
}

/**
 * Diverged: swarm-mail applies `.default()` to `modified` (required output).
 */
export interface HumanFeedbackEvent extends BaseEvent {
  type: "human_feedback";
  epic_id: string;
  accepted: boolean;
  modified?: boolean;
  notes?: string;
}

/**
 * Diverged: the dashboard tolerates `null` for nullable DB columns,
 * `issue_type` as a free-form string, and consumes `metadata`; the canonical
 * schema uses a closed enum, rejects `null`, and has no `metadata`.
 */
export interface CellCreatedEvent extends BaseEvent {
  type: "cell_created";
  cell_id: string;
  title: string;
  description?: string | null;
  issue_type?: string;
  priority?: number;
  parent_id?: string | null;
  created_by?: string | null;
  metadata?: Record<string, unknown> | null;
}

/**
 * Diverged: the dashboard tracks mutable cell fields directly; the canonical
 * schema emits a `fields_changed` list instead.
 */
export interface CellUpdatedEvent extends BaseEvent {
  type: "cell_updated";
  cell_id: string;
  title?: string;
  description?: string | null;
  priority?: number;
  status?: string;
}

/**
 * Diverged: the dashboard uses `from_status`/`to_status`; the canonical
 * schema uses `old_status`/`new_status` enums plus `reason`/`changed_by`.
 */
export interface CellStatusChangedEvent extends BaseEvent {
  type: "cell_status_changed";
  cell_id: string;
  from_status: string;
  to_status: string;
}

/**
 * Diverged: swarm-mail requires `reason`.
 */
export interface CellClosedEvent extends BaseEvent {
  type: "cell_closed";
  cell_id: string;
  reason?: string;
}

// ============================================================================
// Union Type (dashboard narrowing: excludes coordinator_* / validation_* events)
// ============================================================================

export type AgentEvent =
  // Agent events
  | AgentRegisteredEvent
  | AgentActiveEvent
  // Message events
  | MessageSentEvent
  | MessageReadEvent
  | MessageAckedEvent
  | ThreadCreatedEvent
  | ThreadActivityEvent
  // File events
  | FileReservedEvent
  | FileReleasedEvent
  | FileConflictEvent
  // Task events
  | TaskStartedEvent
  | TaskProgressEvent
  | TaskCompletedEvent
  | TaskBlockedEvent
  // Eval/Learning events
  | DecompositionGeneratedEvent
  | SubtaskOutcomeEvent
  | HumanFeedbackEvent
  // Cell/Hive events
  | CellCreatedEvent
  | CellUpdatedEvent
  | CellStatusChangedEvent
  | CellClosedEvent
  | EpicCreatedEvent
  | HiveSyncedEvent
  // Memory events
  | MemoryStoredEvent
  | MemoryFoundEvent
  | MemoryUpdatedEvent
  | MemoryValidatedEvent
  | MemoryDeletedEvent
  // CASS events
  | CassSearchedEvent
  | CassViewedEvent
  | CassIndexedEvent
  // Skills events
  | SkillLoadedEvent
  | SkillCreatedEvent
  // Decision trace events
  | DecisionRecordedEvent
  // Compaction events
  | CompactionTriggeredEvent
  | SwarmDetectedEvent
  | ContextInjectedEvent
  | ContextCompactedEvent
  | CheckpointCreatedEvent
  // Swarm checkpoint events
  | SwarmCheckpointedEvent
  | SwarmRecoveredEvent
  // Swarm lifecycle events
  | SwarmStartedEvent
  | WorkerSpawnedEvent
  | WorkerCompletedEvent
  | ReviewStartedEvent
  | ReviewCompletedEvent
  | SwarmCompletedEvent;

// ============================================================================
// Connection State (UI-only)
// ============================================================================

export type ConnectionState =
  | "connecting"
  | "connected"
  | "error"
  | "reconnecting"
  | "closed";

export interface UseEventSourceState {
  state: ConnectionState;
  error?: Error;
  lastEventId?: string;
  retryCount: number;
}
