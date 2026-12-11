/**
 * Materialized view updates for the legacy PGlite-compatible event store.
 *
 * @module streams/store/projections
 */

import type { DatabaseAdapter } from "../../types/database";
import { isOperationIdUniqueViolation } from "../../operation-id-conflict.js";
import {
  type AgentEvent,
  type AgentRegisteredEvent,
  type MessageSentEvent,
  type FileReservedEvent,
} from "../events";

/**
 * Update materialized views based on event type
 *
 * This is called after each event is appended.
 * Views are denormalized for fast reads.
 */
export async function updateMaterializedViews(
  db: DatabaseAdapter,
  event: AgentEvent & { id: number; sequence: number },
): Promise<void> {
  try {
    switch (event.type) {
      case "agent_registered":
        await handleAgentRegistered(
          db,
          event as AgentRegisteredEvent & { id: number; sequence: number },
        );
        break;

      case "agent_active":
        await db.query(
          `UPDATE agents SET last_active_at = $1 WHERE project_key = $2 AND name = $3`,
          [event.timestamp, event.project_key, event.agent_name],
        );
        break;

      case "message_sent":
        await handleMessageSent(
          db,
          event as MessageSentEvent & { id: number; sequence: number },
        );
        break;

      case "message_read":
        await db.query(
          `UPDATE message_recipients SET read_at = $1 WHERE message_id = $2 AND agent_name = $3`,
          [event.timestamp, event.message_id, event.agent_name],
        );
        break;

      case "message_acked":
        await db.query(
          `UPDATE message_recipients SET acked_at = $1 WHERE message_id = $2 AND agent_name = $3`,
          [event.timestamp, event.message_id, event.agent_name],
        );
        break;

      // Thread events - no materialized views needed (query events directly)
      case "thread_created":
      case "thread_activity":
        // No-op - these are observability events, not state changes
        break;

      case "file_reserved":
        await handleFileReserved(
          db,
          event as FileReservedEvent & { id: number; sequence: number },
        );
        break;

      case "file_released":
        await handleFileReleased(db, event);
        break;

      // Task events don't need materialized views (query events directly)
      case "task_started":
      case "task_progress":
      case "task_completed":
      case "task_blocked":
        // No-op for now - could add task tracking table later
        break;

      // Eval capture events - update eval_records projection
      case "decomposition_generated":
        await handleDecompositionGenerated(db, event);
        break;

      case "subtask_outcome":
        await handleSubtaskOutcome(db, event);
        break;

      case "human_feedback":
        await handleHumanFeedback(db, event);
        break;

      // Swarm checkpoint events - update swarm_contexts table
      case "swarm_checkpointed":
        await handleSwarmCheckpointed(db, event);
        break;

      case "swarm_recovered":
        await handleSwarmRecovered(db, event);
        break;

      // Swarm lifecycle events - no materialized views needed (query events directly)
      case "swarm_started":
      case "worker_spawned":
      case "worker_completed":
      case "review_started":
      case "review_completed":
      case "swarm_completed":
      case "file_conflict":
        // No-op - these are observability events, not state changes
        break;
    }
  } catch (error) {
    console.error("[SwarmMail] Failed to update materialized views", {
      eventType: event.type,
      eventId: event.id,
      error,
    });
    throw error;
  }
}

async function handleAgentRegistered(
  db: DatabaseAdapter,
  event: AgentRegisteredEvent & { id: number; sequence: number },
): Promise<void> {
  await db.query(
    `INSERT INTO agents (project_key, name, program, model, task_description, registered_at, last_active_at)
     VALUES ($1, $2, $3, $4, $5, $6, $6)
     ON CONFLICT (project_key, name) DO UPDATE SET
       program = EXCLUDED.program,
       model = EXCLUDED.model,
       task_description = EXCLUDED.task_description,
       last_active_at = EXCLUDED.last_active_at`,
    [
      event.project_key,
      event.agent_name,
      event.program,
      event.model,
      event.task_description || null,
      event.timestamp,
    ],
  );
}

/**
 * Replay repair for a keyed message_sent whose projection was lost by a crash
 * between event insert and projection: re-run it idempotently.
 */
export async function repairKeyedProjection(
  db: DatabaseAdapter,
  event: AgentEvent & { id: number; sequence: number },
): Promise<void> {
  if (event.type !== "message_sent" || !event.operation_id) return;
  const readMessageId = async () =>
    (
      await db.query<{ id: number }>("SELECT id FROM messages WHERE operation_id = $1", [
        event.operation_id,
      ])
    ).rows[0]?.id;
  if ((await readMessageId()) === undefined) {
    try {
      await handleMessageSent(db, event as MessageSentEvent & { id: number; sequence: number });
    } catch (error) {
      // Lost the race to a concurrent projection: fall through and make the
      // winner's row recipient-complete.
      if (!isOperationIdUniqueViolation(error, "messages")) throw error;
    }
  }
  const messageId = await readMessageId();
  if (messageId === undefined) {
    throw new Error(`[SwarmMail] keyed message projection missing for ${event.operation_id}`);
  }
  for (const agent of event.to_agents) {
    await db.query(
      `INSERT INTO message_recipients (message_id, agent_name) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [messageId, agent],
    );
  }
}

async function handleMessageSent(
  db: DatabaseAdapter,
  event: MessageSentEvent & { id: number; sequence: number },
): Promise<void> {
  // Insert message
  const result = await db.query<{ id: number }>(
    `INSERT INTO messages (project_key, from_agent, subject, body, thread_id, importance, ack_required, created_at, operation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      event.project_key,
      event.from_agent,
      event.subject,
      event.body,
      event.thread_id || null,
      event.importance,
      event.ack_required,
      event.timestamp,
      event.operation_id ?? null,
    ],
  );

  const msgRow = result.rows[0];
  if (!msgRow) {
    throw new Error("Failed to insert message - no row returned");
  }
  const messageId = msgRow.id;

  // FIX: Bulk insert recipients to avoid N+1 queries
  if (event.to_agents.length > 0) {
    const values = event.to_agents.map((_, i) => `($1, $${i + 2})`).join(", ");
    const params = [messageId, ...event.to_agents];

    await db.query(
      `INSERT INTO message_recipients (message_id, agent_name)
       VALUES ${values}
       ON CONFLICT DO NOTHING`,
      params,
    );
  }
}

async function handleFileReserved(
  db: DatabaseAdapter,
  event: FileReservedEvent & { id: number; sequence: number },
): Promise<void> {
  // FIX: Bulk insert reservations to avoid N+1 queries
  if (event.paths.length > 0) {
    // Each path gets its own VALUES clause with placeholders:
    // ($1=project_key, $2=agent_name, $3=path1, $4=exclusive, $5=reason, $6=created_at, $7=expires_at, $8=lock_holder_id1)
    // ($1=project_key, $2=agent_name, $9=path2, $4=exclusive, $5=reason, $6=created_at, $7=expires_at, $10=lock_holder_id2)
    // etc.
    const lockHolderIds = event.lock_holder_ids || [];
    const baseParamCount = 3 + event.paths.length; // project_key, agent_name, ...paths

    const values = event.paths
      .map(
        (_, i) =>
          `($1, $2, $${i + 3}, $${baseParamCount}, $${baseParamCount + 1}, $${baseParamCount + 2}, $${baseParamCount + 3}, $${baseParamCount + 4 + i})`,
      )
      .join(", ");

    const params = [
      event.project_key, // $1
      event.agent_name, // $2
      ...event.paths, // $3, $4, ... (one per path)
      event.exclusive, // $baseParamCount
      event.reason || null, // $baseParamCount+1
      event.timestamp, // $baseParamCount+2
      event.expires_at, // $baseParamCount+3
      ...lockHolderIds.map((id, i) => id || null), // $baseParamCount+4, $baseParamCount+5, ... (one per path)
    ];

    // FIX: Make idempotent by deleting existing active reservations first
    // This handles retry scenarios (network timeouts, etc.) without creating duplicates
    if (event.paths.length > 0) {
      await db.query(
        `DELETE FROM reservations 
         WHERE project_key = $1 
           AND agent_name = $2 
           AND path_pattern = ANY($3)
           AND released_at IS NULL`,
        [event.project_key, event.agent_name, event.paths],
      );
    }

    await db.query(
      `INSERT INTO reservations (project_key, agent_name, path_pattern, exclusive, reason, created_at, expires_at, lock_holder_id)
       VALUES ${values}`,
      params,
    );

  }
}

async function handleFileReleased(
  db: DatabaseAdapter,
  event: AgentEvent & { id: number; sequence: number },
): Promise<void> {
  if (event.type !== "file_released") return;

  const targetAgent = event.target_agent ?? event.agent_name;

  if (event.reservation_ids && event.reservation_ids.length > 0) {
    // Release specific reservations
    await db.query(
      `UPDATE reservations SET released_at = $1 WHERE id = ANY($2)`,
      [event.timestamp, event.reservation_ids],
    );
  } else if (event.paths && event.paths.length > 0) {
    // Release by path
    await db.query(
      `UPDATE reservations SET released_at = $1
       WHERE project_key = $2 AND agent_name = $3 AND path_pattern = ANY($4) AND released_at IS NULL`,
      [event.timestamp, event.project_key, targetAgent, event.paths],
    );
  } else if (event.release_all) {
    // Release all reservations in project
    await db.query(
      `UPDATE reservations SET released_at = $1
       WHERE project_key = $2 AND released_at IS NULL`,
      [event.timestamp, event.project_key],
    );
  } else {
    // Release all for agent
    await db.query(
      `UPDATE reservations SET released_at = $1
       WHERE project_key = $2 AND agent_name = $3 AND released_at IS NULL`,
      [event.timestamp, event.project_key, targetAgent],
    );
  }
}

async function handleDecompositionGenerated(
  db: DatabaseAdapter,
  event: AgentEvent & { id: number; sequence: number },
): Promise<void> {
  if (event.type !== "decomposition_generated") return;

  await db.query(
    `INSERT INTO eval_records (
      id, project_key, task, context, strategy, epic_title, subtasks, 
      created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
    ON CONFLICT (id) DO NOTHING`,
    [
      event.epic_id,
      event.project_key,
      event.task,
      event.context || null,
      event.strategy,
      event.epic_title,
      JSON.stringify(event.subtasks),
      event.timestamp,
    ],
  );
}

async function handleSubtaskOutcome(
  db: DatabaseAdapter,
  event: AgentEvent & { id: number; sequence: number },
): Promise<void> {
  if (event.type !== "subtask_outcome") return;

  // Fetch current record to compute metrics
  const result = await db.query<{
    outcomes: string | null;
    subtasks: string;
  }>(`SELECT outcomes, subtasks FROM eval_records WHERE id = $1`, [
    event.epic_id,
  ]);

  if (!result.rows[0]) {
    console.warn(
      `[SwarmMail] No eval_record found for epic_id ${event.epic_id}`,
    );
    return;
  }

  const row = result.rows[0];
  // PGlite returns JSONB columns as already-parsed objects
  const subtasks = (
    typeof row.subtasks === "string" ? JSON.parse(row.subtasks) : row.subtasks
  ) as Array<{
    title: string;
    files: string[];
  }>;
  const outcomes = row.outcomes
    ? ((typeof row.outcomes === "string"
        ? JSON.parse(row.outcomes)
        : row.outcomes) as Array<{
        bead_id: string;
        planned_files: string[];
        actual_files: string[];
        duration_ms: number;
        error_count: number;
        retry_count: number;
        success: boolean;
      }>)
    : [];

  // Create new outcome
  const newOutcome = {
    bead_id: event.bead_id,
    planned_files: event.planned_files,
    actual_files: event.actual_files,
    duration_ms: event.duration_ms,
    error_count: event.error_count,
    retry_count: event.retry_count,
    success: event.success,
  };

  // Append to outcomes array
  const updatedOutcomes = [...outcomes, newOutcome];

  // Compute metrics
  const fileOverlapCount = computeFileOverlap(subtasks);
  const scopeAccuracy = computeScopeAccuracy(
    event.planned_files,
    event.actual_files,
  );
  const timeBalanceRatio = computeTimeBalanceRatio(updatedOutcomes);
  const overallSuccess = updatedOutcomes.every((o) => o.success);
  const totalDurationMs = updatedOutcomes.reduce(
    (sum, o) => sum + o.duration_ms,
    0,
  );
  const totalErrors = updatedOutcomes.reduce(
    (sum, o) => sum + o.error_count,
    0,
  );

  // Update record
  await db.query(
    `UPDATE eval_records SET
      outcomes = $1,
      file_overlap_count = $2,
      scope_accuracy = $3,
      time_balance_ratio = $4,
      overall_success = $5,
      total_duration_ms = $6,
      total_errors = $7,
      updated_at = $8
    WHERE id = $9`,
    [
      JSON.stringify(updatedOutcomes),
      fileOverlapCount,
      scopeAccuracy,
      timeBalanceRatio,
      overallSuccess,
      totalDurationMs,
      totalErrors,
      event.timestamp,
      event.epic_id,
    ],
  );
}

async function handleHumanFeedback(
  db: DatabaseAdapter,
  event: AgentEvent & { id: number; sequence: number },
): Promise<void> {
  if (event.type !== "human_feedback") return;

  await db.query(
    `UPDATE eval_records SET
      human_accepted = $1,
      human_modified = $2,
      human_notes = $3,
      updated_at = $4
    WHERE id = $5`,
    [
      event.accepted,
      event.modified,
      event.notes || null,
      event.timestamp,
      event.epic_id,
    ],
  );
}

async function handleSwarmCheckpointed(
  db: DatabaseAdapter,
  event: AgentEvent & { id: number; sequence: number },
): Promise<void> {
  if (event.type !== "swarm_checkpointed") return;

  await db.query(
    `INSERT INTO swarm_contexts (
      id, project_key, epic_id, bead_id, strategy, files, dependencies, 
      directives, recovery, created_at, checkpointed_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $10)
    ON CONFLICT (project_key, epic_id, bead_id) DO UPDATE SET
      id = EXCLUDED.id,
      strategy = EXCLUDED.strategy,
      files = EXCLUDED.files,
      dependencies = EXCLUDED.dependencies,
      directives = EXCLUDED.directives,
      recovery = EXCLUDED.recovery,
      checkpointed_at = EXCLUDED.checkpointed_at,
      updated_at = EXCLUDED.updated_at`,
    [
      event.bead_id, // Use bead_id as the unique id
      event.project_key,
      event.epic_id,
      event.bead_id,
      event.strategy,
      JSON.stringify(event.files),
      JSON.stringify(event.dependencies),
      JSON.stringify(event.directives),
      JSON.stringify(event.recovery),
      event.timestamp,
    ],
  );
}

async function handleSwarmRecovered(
  db: DatabaseAdapter,
  event: AgentEvent & { id: number; sequence: number },
): Promise<void> {
  if (event.type !== "swarm_recovered") return;

  // Update swarm_contexts to mark as recovered
  await db.query(
    `UPDATE swarm_contexts SET
      recovered_at = $1,
      recovered_from_checkpoint = $2,
      updated_at = $1
    WHERE project_key = $3 AND epic_id = $4 AND bead_id = $5`,
    [
      event.timestamp,
      event.recovered_from_checkpoint,
      event.project_key,
      event.epic_id,
      event.bead_id,
    ],
  );
}

// ============================================================================
// Metric Computation Helpers
// ============================================================================

/**
 * Count files that appear in multiple subtasks
 */
function computeFileOverlap(subtasks: Array<{ files: string[] }>): number {
  const fileCount = new Map<string, number>();

  for (const subtask of subtasks) {
    for (const file of subtask.files) {
      fileCount.set(file, (fileCount.get(file) || 0) + 1);
    }
  }

  return Array.from(fileCount.values()).filter((count) => count > 1).length;
}

/**
 * Compute scope accuracy: intersection(actual, planned) / planned.length
 */
function computeScopeAccuracy(planned: string[], actual: string[]): number {
  if (planned.length === 0) return 1.0;

  const plannedSet = new Set(planned);
  const intersection = actual.filter((file) => plannedSet.has(file));

  return intersection.length / planned.length;
}

/**
 * Compute time balance ratio: max(duration) / min(duration)
 * Lower is better (more balanced)
 */
function computeTimeBalanceRatio(
  outcomes: Array<{ duration_ms: number }>,
): number | null {
  if (outcomes.length === 0) return null;

  const durations = outcomes.map((o) => o.duration_ms);
  const max = Math.max(...durations);
  const min = Math.min(...durations);

  if (min === 0) return null;

  return max / min;
}
