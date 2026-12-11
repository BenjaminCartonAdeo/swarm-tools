/**
 * Event Store - Drizzle ORM Implementation
 *
 * Drizzle-based implementation of event store operations.
 * Replaces raw SQL queries with type-safe Drizzle query builder.
 *
 * Core operations:
 * - appendEvent(): Add events to the log
 * - readEvents(): Read events with filters
 * - getLatestSequence(): Get max sequence number
 *
 * All state changes go through events. Projections compute current state.
 *
 * The implementation is split by concern under `./store-drizzle/`; this file
 * is the stable public surface and re-exports every symbol for existing
 * importers.
 */

export * from "./store-drizzle/index.js";
