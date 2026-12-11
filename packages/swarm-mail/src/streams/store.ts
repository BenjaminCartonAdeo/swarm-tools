/**
 * Event Store - Append-only event log (DEPRECATED - use store-drizzle.ts)
 *
 * Legacy PGlite-based event store. This file exists only for backward compatibility
 * and migration support. New code should use store-drizzle.ts instead.
 *
 * The implementation is split by concern under `./store/`; this file is the
 * stable public surface and re-exports every symbol for existing importers.
 *
 * @deprecated Use store-drizzle.ts with DatabaseAdapter
 */
export * from "./store/index.js";
