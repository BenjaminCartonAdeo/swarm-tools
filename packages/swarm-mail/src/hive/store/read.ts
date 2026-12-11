/**
 * Cell event reads.
 *
 * @module beads/store/read
 */

import { and, eq, gte, gt, inArray, lte, sql } from "drizzle-orm";
import type { SwarmDb } from "../../db/client.js";
import { eventsTable } from "../../db/schema/streams.js";
import type { CellEvent } from "../events.js";
import { parseTimestamp } from "./timestamps.js";

/**
 * Options for reading cell events
 */
export interface ReadCellEventsOptions {
  /** Filter by project key */
  projectKey?: string;
  /** Filter by cell ID */
  cellId?: string;
  /** Filter by event types */
  types?: CellEvent["type"][];
  /** Events after this timestamp */
  since?: number;
  /** Events before this timestamp */
  until?: number;
  /** Events after this sequence number */
  afterSequence?: number;
  /** Maximum number of events to return */
  limit?: number;
  /** Skip this many events (pagination) */
  offset?: number;
}

/**
 * Read cell events with optional filters using Drizzle
 *
 * @param db - Drizzle database instance
 * @param options - Filter options
 * @returns Array of cell events with id and sequence
 */
export async function readCellEventsDrizzle(
  db: SwarmDb,
  options: ReadCellEventsOptions = {},
): Promise<Array<CellEvent & { id: number; sequence: number }>> {
  const conditions = [];

  // Always filter for cell events (type starts with "cell_")
  conditions.push(sql`${eventsTable.type} LIKE 'cell_%'`);

  if (options.projectKey) {
    conditions.push(eq(eventsTable.project_key, options.projectKey));
  }

  if (options.cellId) {
    // cell_id is stored in data JSON field
    // Use json_extract for SQLite compatibility
    conditions.push(sql`json_extract(${eventsTable.data}, '$.cell_id') = ${options.cellId}`);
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
      type: row.type as CellEvent["type"],
      project_key: row.project_key,
      timestamp: parseTimestamp(row.timestamp),
      sequence: row.sequence ?? 0,
      ...data,
    } as CellEvent & { id: number; sequence: number };
  });
}
