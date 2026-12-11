/**
 * Beads Event Store - Drizzle ORM Implementation
 *
 * Drizzle-based implementation of cell event store operations.
 * Replaces raw SQL queries with type-safe Drizzle query builder.
 *
 * ## Architecture
 * - Cell events stored in shared `events` table (same as agent/message events)
 * - Events trigger updateProjections() to update materialized views
 * - Events are NOT replayed for state (hybrid model - projections are source of truth)
 * - Event log provides audit trail and debugging for swarm coordination
 *
 * ## Event Flow
 * 1. appendCellEvent() -> INSERT INTO events
 * 2. updateProjections() -> UPDATE materialized views (beads, dependencies, labels, etc.)
 * 3. Query operations read from projections (fast)
 *
 * The implementation is split by concern under `./store/`; this file is the
 * stable public surface and re-exports every symbol for existing importers.
 *
 * @module beads/store
 */

export * from "./store/index.js";

/**
 * Typed conflict: a cell_created lost the unique race on beads.operation_id.
 * The whole batch (event + projection) was rolled back.
 */
export { OperationIdConflictError } from "../operation-id-conflict.js";
