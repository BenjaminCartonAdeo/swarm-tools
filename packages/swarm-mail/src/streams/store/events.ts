/**
 * Event log operations: append, read, replay and idempotency lookup.
 *
 * @module streams/store/events
 */

import { withTiming } from "../index";
import type { DatabaseAdapter } from "../../types/database";
import { isOperationIdUniqueViolation } from "../../operation-id-conflict.js";
import { type AgentEvent } from "../events";
import { getOrCreateAdapter } from "./adapter-cache.js";
import { repairKeyedProjection, updateMaterializedViews } from "./projections.js";

/**
 * Load the persisted event recorded under an idempotency key, or null.
 * Duplicate operation-keyed appends return this record and skip projections.
 */
export async function findEventByOperationId(
  db: DatabaseAdapter,
  operationId: string,
): Promise<(Record<string, unknown> & { id: number; sequence: number }) | null> {
  const found = await db.query<{
    id: number;
    type: string;
    project_key: string;
    timestamp: number;
    sequence: number;
    data: string;
  }>(
    `SELECT id, type, project_key, timestamp, sequence, data
     FROM events WHERE operation_id = $1`,
    [operationId],
  );
  const row = found.rows[0];
  if (!row) return null;
  return {
    ...(JSON.parse(row.data) as Record<string, unknown>),
    type: row.type,
    project_key: row.project_key,
    timestamp: Number(row.timestamp),
    operation_id: operationId,
    id: Number(row.id),
    sequence: Number(row.sequence ?? row.id),
  };
}

// ============================================================================
// Timestamp Parsing
// ============================================================================

/**
 * Maximum safe timestamp before integer overflow (approximately year 2286)
 * PostgreSQL BIGINT can exceed JavaScript's MAX_SAFE_INTEGER (2^53-1)
 */
const TIMESTAMP_SAFE_UNTIL = new Date("2286-01-01").getTime();

/**
 * Parse timestamp from database row.
 *
 * NOTE: Timestamps are stored as BIGINT but parsed as JavaScript number.
 * This is safe for dates before year 2286 (MAX_SAFE_INTEGER = 9007199254740991).
 * For timestamps beyond this range, use BigInt parsing.
 *
 * @param timestamp String representation of Unix timestamp in milliseconds
 * @returns JavaScript number (safe for dates before 2286)
 * @throws Error if timestamp is not a valid number
 */
function parseTimestamp(timestamp: string): number {
  const ts = parseInt(timestamp, 10);
  if (Number.isNaN(ts)) {
    throw new Error(`[SwarmMail] Invalid timestamp: ${timestamp}`);
  }
  if (ts > Number.MAX_SAFE_INTEGER) {
    console.warn(
      `[SwarmMail] Timestamp ${timestamp} exceeds MAX_SAFE_INTEGER (year 2286+), precision may be lost`,
    );
  }
  return ts;
}

/** Timestamp bound shared with parseTimestamp (kept for parity with the original module). */
void TIMESTAMP_SAFE_UNTIL;

// ============================================================================
// Event Store Operations
// ============================================================================

/**
 * Append an event to the log
 *
 * Also updates materialized views (agents, messages, reservations)
 *
 * @param event - Event to append
 * @param projectPath - Optional project path for database location
 * @param dbOverride - Optional database adapter for dependency injection
 */
export async function appendEvent(
  event: AgentEvent,
  projectPath?: string,
  dbOverride?: DatabaseAdapter,
): Promise<AgentEvent & { id: number; sequence: number }> {
  const db = await getOrCreateAdapter(dbOverride, projectPath);

  const operationId = event.operation_id;
  if (operationId) {
    const existing = await findEventByOperationId(db, operationId);
    if (existing) {
      await repairKeyedProjection(db, existing as AgentEvent & { id: number; sequence: number });
      return existing as AgentEvent & { id: number; sequence: number };
    }
  }

  // Extract common fields
  const { type, project_key, timestamp, ...rest } = event;

  // Insert event
  let result: { rows: Array<{ id: number; sequence: number }> };
  try {
    result = await db.query<{ id: number; sequence: number }>(
      `INSERT INTO events (type, project_key, timestamp, data, operation_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, sequence`,
      [type, project_key, timestamp, JSON.stringify(rest), operationId ?? null],
    );
  } catch (error) {
    if (operationId && isOperationIdUniqueViolation(error, "events")) {
      const existing = await findEventByOperationId(db, operationId);
      if (existing) return existing as AgentEvent & { id: number; sequence: number };
    }
    throw error;
  }

  const row = result.rows[0];
  if (!row) {
    throw new Error("Failed to insert event - no row returned");
  }
  const { id, sequence } = row;

  // Update materialized views based on event type
  await updateMaterializedViews(db, { ...event, id, sequence });

  return { ...event, id, sequence };
}

/**
 * Append multiple events in a transaction
 *
 * @param events - Events to append
 * @param projectPath - Optional project path for database location
 * @param dbOverride - Optional database adapter for dependency injection
 */
export async function appendEvents(
  events: AgentEvent[],
  projectPath?: string,
  dbOverride?: DatabaseAdapter,
): Promise<Array<AgentEvent & { id: number; sequence: number }>> {
  return withTiming("appendEvents", async () => {
    const db = await getOrCreateAdapter(dbOverride, projectPath);
    const results: Array<AgentEvent & { id: number; sequence: number }> = [];

    await db.exec("BEGIN");
    try {
      for (const event of events) {
        const { type, project_key, timestamp, ...rest } = event;

        const result = await db.query<{ id: number; sequence: number }>(
          `INSERT INTO events (type, project_key, timestamp, data)
           VALUES ($1, $2, $3, $4)
           RETURNING id, sequence`,
          [type, project_key, timestamp, JSON.stringify(rest)],
        );

        const row = result.rows[0];
        if (!row) {
          throw new Error("Failed to insert event - no row returned");
        }
        const { id, sequence } = row;
        const enrichedEvent = { ...event, id, sequence };

        await updateMaterializedViews(db, enrichedEvent);
        results.push(enrichedEvent);
      }
      await db.exec("COMMIT");
    } catch (e) {
      // FIX: Propagate rollback failures to prevent silent data corruption
      let rollbackError: unknown = null;
      try {
        await db.exec("ROLLBACK");
      } catch (rbErr) {
        rollbackError = rbErr;
        console.error("[SwarmMail] ROLLBACK failed:", rbErr);
      }

      if (rollbackError) {
        // Throw composite error so caller knows both failures
        const compositeError = new Error(
          `Transaction failed: ${e instanceof Error ? e.message : String(e)}. ` +
            `ROLLBACK also failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}. ` +
            `Database may be in inconsistent state.`,
        );
        (compositeError as any).originalError = e;
        (compositeError as any).rollbackError = rollbackError;
        throw compositeError;
      }
      throw e;
    }

    return results;
  });
}

/**
 * Read events with optional filters
 *
 * @param options - Filter options
 * @param projectPath - Optional project path for database location
 * @param dbOverride - Optional database adapter for dependency injection
 */
export async function readEvents(
  options: {
    projectKey?: string;
    types?: AgentEvent["type"][];
    since?: number; // timestamp
    until?: number; // timestamp
    afterSequence?: number;
    limit?: number;
    offset?: number;
  } = {},
  projectPath?: string,
  dbOverride?: DatabaseAdapter,
): Promise<Array<AgentEvent & { id: number; sequence: number }>> {
  return withTiming("readEvents", async () => {
    const db = await getOrCreateAdapter(dbOverride, projectPath);

    const conditions: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    if (options.projectKey) {
      conditions.push(`project_key = $${paramIndex++}`);
      params.push(options.projectKey);
    }

    if (options.types && options.types.length > 0) {
      conditions.push(`type = ANY($${paramIndex++})`);
      params.push(options.types);
    }

    if (options.since !== undefined) {
      conditions.push(`timestamp >= $${paramIndex++}`);
      params.push(options.since);
    }

    if (options.until !== undefined) {
      conditions.push(`timestamp <= $${paramIndex++}`);
      params.push(options.until);
    }

    if (options.afterSequence !== undefined) {
      conditions.push(`sequence > $${paramIndex++}`);
      params.push(options.afterSequence);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    let query = `
      SELECT id, type, project_key, timestamp, sequence, data
      FROM events
      ${whereClause}
      ORDER BY sequence ASC
    `;

    if (options.limit) {
      query += ` LIMIT $${paramIndex++}`;
      params.push(options.limit);
    }

    if (options.offset) {
      query += ` OFFSET $${paramIndex++}`;
      params.push(options.offset);
    }

    const result = await db.query<{
      id: number;
      type: string;
      project_key: string;
      timestamp: string;
      sequence: number;
      data: string;
    }>(query, params);

    return result.rows.map((row) => {
      const data =
        typeof row.data === "string" ? JSON.parse(row.data) : row.data;
      return {
        id: row.id,
        type: row.type as AgentEvent["type"],
        project_key: row.project_key,
        timestamp: parseTimestamp(row.timestamp as string),
        sequence: row.sequence,
        ...data,
      } as AgentEvent & { id: number; sequence: number };
    });
  });
}

/**
 * Get the latest sequence number
 *
 * @param projectKey - Optional project key to filter by
 * @param projectPath - Optional project path for database location
 * @param dbOverride - Optional database adapter for dependency injection
 */
export async function getLatestSequence(
  projectKey?: string,
  projectPath?: string,
  dbOverride?: DatabaseAdapter,
): Promise<number> {
  const db = await getOrCreateAdapter(dbOverride, projectPath);

  const query = projectKey
    ? "SELECT MAX(sequence) as seq FROM events WHERE project_key = $1"
    : "SELECT MAX(sequence) as seq FROM events";

  const params = projectKey ? [projectKey] : [];
  const result = await db.query<{ seq: number | null }>(query, params);

  return result.rows[0]?.seq ?? 0;
}

/**
 * Replay events to rebuild materialized views
 *
 * Useful for:
 * - Recovering from corruption
 * - Migrating to new schema
 * - Debugging state issues
 *
 * @param options - Replay options
 * @param projectPath - Optional project path for database location
 * @param dbOverride - Optional database adapter for dependency injection
 */
export async function replayEvents(
  options: {
    projectKey?: string;
    fromSequence?: number;
    clearViews?: boolean;
  } = {},
  projectPath?: string,
  dbOverride?: DatabaseAdapter,
): Promise<{ eventsReplayed: number; duration: number }> {
  return withTiming("replayEvents", async () => {
    const startTime = Date.now();
    const db = await getOrCreateAdapter(dbOverride, projectPath);

    // Optionally clear materialized views
    if (options.clearViews) {
      if (options.projectKey) {
        // Use parameterized queries to prevent SQL injection
        await db.query(
          `DELETE FROM message_recipients WHERE message_id IN (
            SELECT id FROM messages WHERE project_key = $1
          )`,
          [options.projectKey],
        );
        await db.query(`DELETE FROM messages WHERE project_key = $1`, [
          options.projectKey,
        ]);
        await db.query(`DELETE FROM reservations WHERE project_key = $1`, [
          options.projectKey,
        ]);
        await db.query(`DELETE FROM agents WHERE project_key = $1`, [
          options.projectKey,
        ]);
      } else {
        await db.exec(`
          DELETE FROM message_recipients;
          DELETE FROM messages;
          DELETE FROM reservations;
          DELETE FROM agents;
        `);
      }
    }

    // Read all events
    const events = await readEvents(
      {
        projectKey: options.projectKey,
        afterSequence: options.fromSequence,
      },
      projectPath,
    );

    // Replay each event
    for (const event of events) {
      await updateMaterializedViews(db, event);
    }

    return {
      eventsReplayed: events.length,
      duration: Date.now() - startTime,
    };
  });
}

/**
 * Replay events in batches to avoid OOM
 *
 * For large event logs (>100k events), use this instead of replayEvents()
 * to keep memory usage constant.
 *
 * Example:
 * ```typescript
 * const result = await replayEventsBatched(
 *   "my-project",
 *   async (events, progress) => {
 *     console.log(`Replayed ${progress.processed}/${progress.total} (${progress.percent}%)`);
 *   },
 *   { batchSize: 1000, clearViews: true },
 *   "/path/to/project"
 * );
 * console.log(`Replayed ${result.eventsReplayed} events in ${result.duration}ms`);
 * ```
 *
 * @param projectKey Project key to filter events
 * @param onBatch Callback invoked for each batch with progress
 * @param options Configuration options
 * @param options.batchSize Number of events per batch (default 1000)
 * @param options.fromSequence Start from this sequence number (default 0)
 * @param options.clearViews Clear materialized views before replay (default false)
 * @param projectPath Path to project database
 */
export async function replayEventsBatched(
  projectKey: string,
  onBatch: (
    events: Array<AgentEvent & { id: number; sequence: number }>,
    progress: { processed: number; total: number; percent: number },
  ) => Promise<void>,
  options: {
    batchSize?: number;
    fromSequence?: number;
    clearViews?: boolean;
  } = {},
  projectPath?: string,
  dbOverride?: DatabaseAdapter,
): Promise<{ eventsReplayed: number; duration: number }> {
  return withTiming("replayEventsBatched", async () => {
    const startTime = Date.now();
    const batchSize = options.batchSize ?? 1000;
    const fromSequence = options.fromSequence ?? 0;
    const db = await getOrCreateAdapter(dbOverride, projectPath);

    // Optionally clear materialized views
    if (options.clearViews) {
      await db.query(
        `DELETE FROM message_recipients WHERE message_id IN (
          SELECT id FROM messages WHERE project_key = $1
        )`,
        [projectKey],
      );
      await db.query(`DELETE FROM messages WHERE project_key = $1`, [
        projectKey,
      ]);
      await db.query(`DELETE FROM reservations WHERE project_key = $1`, [
        projectKey,
      ]);
      await db.query(`DELETE FROM agents WHERE project_key = $1`, [projectKey]);
    }

    // Get total count first
    const countResult = await db.query<{ count: string }>(
      `SELECT COUNT(*) as count FROM events WHERE project_key = $1 AND sequence > $2`,
      [projectKey, fromSequence],
    );
    const total = parseInt(countResult.rows[0]?.count ?? "0");

    if (total === 0) {
      return { eventsReplayed: 0, duration: Date.now() - startTime };
    }

    let processed = 0;
    let offset = 0;

    while (processed < total) {
      // Fetch batch
      const events = await readEvents(
        {
          projectKey,
          afterSequence: fromSequence,
          limit: batchSize,
          offset,
        },
        projectPath,
      );

      if (events.length === 0) break;

      // Update materialized views for this batch
      for (const event of events) {
        await updateMaterializedViews(db, event);
      }

      processed += events.length;
      const percent = Math.round((processed / total) * 100);

      // Report progress
      await onBatch(events, { processed, total, percent });

      offset += batchSize;
    }

    return {
      eventsReplayed: processed,
      duration: Date.now() - startTime,
    };
  });
}
