/**
 * Event log operations (Drizzle implementation).
 *
 * @module streams/store-drizzle/events
 */

import { and, eq, gte, gt, inArray, lte, sql } from "drizzle-orm";
import type { SwarmDb } from "../../db/client.js";
import { isOperationIdUniqueViolation } from "../../operation-id-conflict.js";
import type { AgentEvent } from "../events.js";
import { eventsTable } from "../../db/schema/streams.js";
import {
  repairKeyedProjectionDrizzle,
  updateMaterializedViewsDrizzle,
} from "./projections.js";

/**
 * Append an event to the log using Drizzle
 *
 * @param db - Drizzle database instance
 * @param event - Event to append
 * @returns Event with id and sequence
 */
export async function appendEventDrizzle(
  db: SwarmDb,
  event: AgentEvent,
): Promise<AgentEvent & { id: number; sequence: number }> {
  const { type, project_key, timestamp, ...rest } = event;
  const operationId = event.operation_id;

  const loadExisting = async () => {
    if (!operationId) return null;
    const found = await db
      .select()
      .from(eventsTable)
      .where(eq(eventsTable.operation_id, operationId))
      .limit(1);
    const existing = found[0];
    if (!existing) return null;
    return {
      ...(JSON.parse(existing.data) as Record<string, unknown>),
      type: existing.type,
      project_key: existing.project_key,
      timestamp: Number(existing.timestamp),
      operation_id: operationId,
      id: existing.id,
      sequence: existing.sequence ?? existing.id,
    } as unknown as AgentEvent & { id: number; sequence: number };
  };

  // Idempotent replay: return the persisted record, never re-run projections
  const replayed = await loadExisting();
  if (replayed) {
    await repairKeyedProjectionDrizzle(db, replayed);
    return replayed;
  }

  // Insert event
  let result: Array<{ id: number; sequence: number | null }>;
  try {
    result = await db
      .insert(eventsTable)
      .values({
        type,
        project_key,
        timestamp,
        data: JSON.stringify(rest),
        operation_id: operationId ?? null,
        // sequence omitted - auto-assigned by database (SERIAL in PGlite, trigger in LibSQL)
      })
      .returning({ id: eventsTable.id, sequence: eventsTable.sequence });
  } catch (error) {
    if (operationId && isOperationIdUniqueViolation(error, "events")) {
      const raced = await loadExisting();
      if (raced) return raced;
    }
    throw error;
  }

  const row = result[0];
  if (!row || row.sequence === null || row.sequence === undefined) {
    throw new Error("Failed to insert event - no row returned or sequence is null");
  }

  const { id, sequence } = row;

  // Update materialized views based on event type
  await updateMaterializedViewsDrizzle(db, { ...event, id, sequence });

  return { ...event, id, sequence };
}

/**
 * Read events with optional filters using Drizzle
 *
 * @param db - Drizzle database instance
 * @param options - Filter options
 * @returns Array of events with id and sequence
 */
export async function readEventsDrizzle(
  db: SwarmDb,
  options: {
    projectKey?: string;
    types?: AgentEvent["type"][];
    since?: number;
    until?: number;
    afterSequence?: number;
    limit?: number;
    offset?: number;
  } = {},
): Promise<Array<AgentEvent & { id: number; sequence: number }>> {
  const conditions = [];

  if (options.projectKey) {
    conditions.push(eq(eventsTable.project_key, options.projectKey));
  }

  if (options.types && options.types.length > 0) {
    conditions.push(inArray(eventsTable.type, options.types));
  }

  if (options.since !== undefined) {
    conditions.push(gte(eventsTable.timestamp, options.since));
  }

  if (options.until !== undefined) {
    conditions.push(lte(eventsTable.timestamp, options.until));
  }

  if (options.afterSequence !== undefined) {
    conditions.push(gt(eventsTable.sequence, options.afterSequence));
  }

  let query = db
    .select()
    .from(eventsTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(eventsTable.sequence)
    .$dynamic();

  if (options.limit) {
    query = query.limit(options.limit);
  }

  if (options.offset) {
    query = query.offset(options.offset);
  }

  const rows = await query;

  return rows.map((row) => {
    const data = typeof row.data === "string" ? JSON.parse(row.data) : row.data;
    return {
      id: row.id,
      type: row.type as AgentEvent["type"],
      project_key: row.project_key,
      timestamp: row.timestamp,
      sequence: row.sequence ?? 0,
      ...data,
    } as AgentEvent & { id: number; sequence: number };
  });
}

/**
 * Get the latest sequence number using Drizzle
 *
 * @param db - Drizzle database instance
 * @param projectKey - Optional project key to filter by
 * @returns Latest sequence number (0 if no events)
 */
export async function getLatestSequenceDrizzle(
  db: SwarmDb,
  projectKey?: string,
): Promise<number> {
  const condition = projectKey
    ? eq(eventsTable.project_key, projectKey)
    : undefined;

  const result = await db
    .select({ seq: sql<number>`MAX(${eventsTable.sequence})` })
    .from(eventsTable)
    .where(condition);

  return result[0]?.seq ?? 0;
}
