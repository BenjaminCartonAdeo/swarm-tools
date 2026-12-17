/**
 * LibSQL Test Database Helper
 *
 * Replaces test-server.ts for libSQL-based tests.
 * Creates in-memory libSQL databases with full schema.
 *
 * ## Performance Impact
 * - libSQL in-memory initialization is faster than PGlite WASM (~10ms vs ~500ms)
 * - Each test gets a fresh database (no shared state concerns)
 * - No TRUNCATE needed between tests (create new instance instead)
 *
 * ## Usage
 * ```typescript
 * import { createTestLibSQLDb } from './test-libsql';
 *
 * test("my test", async () => {
 *   const { client, db } = await createTestLibSQLDb();
 *   // Use client for raw SQL, db for Drizzle queries
 *   await db.query.agents.findMany();
 * });
 * ```
 *
 * ## Schema Coverage
 * - All streams tables (events, agents, messages, reservations, locks)
 * - All hive tables (beads, dependencies, labels, comments)
 * - All durable primitive tables (cursors; `deferred` is created lazily by its Effect layer)
 * - All memory tables (memories with vector support, FTS5)
 * - Learning system tables (eval_records, swarm_contexts)
 *
 * ## Key Differences from PGlite
 * - SERIAL → INTEGER PRIMARY KEY AUTOINCREMENT
 * - JSONB → TEXT (store JSON.stringify)
 * - TIMESTAMPTZ → TEXT (ISO 8601)
 * - BOOLEAN → INTEGER (0/1)
 * - $1, $2 params → ? params
 * - vector(N) → F32_BLOB(N)
 * - TEXT[] → TEXT (JSON array as string)
 */

import type { Client } from "@libsql/client";
import { createClient } from "@libsql/client";
import type { SwarmDb } from "./db/client.js";
import { createDrizzleClient } from "./db/drizzle.js";
import type { DatabaseAdapter, QueryResult } from "./types/database.js";
import { convertPlaceholders } from "./libsql.js";
import { createHiveAdapter } from "./hive/adapter/create.js";
import { createLibSQLMemorySchema } from "./memory/libsql-schema.js";
import { createLibSQLStreamsSchema } from "./streams/libsql-schema.js";

/**
 * Test DatabaseAdapter that wraps a libSQL client with automatic $N → ? conversion.
 *
 * Hive source files use PostgreSQL $1, $2 param syntax. This adapter transparently
 * converts them to libSQL's ? placeholders so tests can use the original SQL.
 *
 * @example
 * ```typescript
 * const adapter = createTestDatabaseAdapter(client);
 * // Works with PostgreSQL syntax
 * await adapter.query("SELECT * FROM beads WHERE id = $1", ["bd-123"]);
 * ```
 */
class TestDatabaseAdapter implements DatabaseAdapter {
	constructor(private client: Client) {}

	async query<T = unknown>(
		sql: string,
		params?: unknown[],
	): Promise<QueryResult<T>> {
		const converted = convertPlaceholders(sql, params);
		const result = await this.client.execute({
			sql: converted.sql,
			args: converted.params as any,
		});
		return { rows: result.rows as T[] };
	}

	async exec(sql: string): Promise<void> {
		const converted = convertPlaceholders(sql);
		// libSQL's `execute` runs a single statement only; production `exec`
		// supports multi-statement SQL, so tests must too (migrations rely on it).
		await this.client.executeMultiple(converted.sql);
	}

	async transaction<T>(fn: (tx: DatabaseAdapter) => Promise<T>): Promise<T> {
		// For tests, we just execute inline without proper transaction isolation
		// This matches the behavior of the test-server.ts implementation
		return await fn(this);
	}

	async close(): Promise<void> {
		this.client.close();
	}

	/**
	 * Get the underlying libSQL client for Drizzle ORM
	 */
	getClient(): Client {
		return this.client;
	}
}

/**
 * Create a test DatabaseAdapter with automatic $N → ? conversion.
 *
 * Wraps a libSQL client to transparently convert PostgreSQL-style parameters
 * to libSQL-style parameters. Use this in tests that need to run hive SQL
 * queries without manual conversion.
 *
 * @param client - libSQL client instance
 * @returns DatabaseAdapter with automatic conversion
 */
export function createTestDatabaseAdapter(client: Client): DatabaseAdapter {
	return new TestDatabaseAdapter(client);
}

/**
 * Create a test libSQL database with full schema.
 *
 * Returns the raw libSQL client, Drizzle-wrapped db instance, and a DatabaseAdapter
 * with automatic $N → ? parameter conversion for hive tests.
 * Schema includes all tables from streams, hive, memory, and learning systems.
 *
 * @returns Object containing client, db, and adapter instances
 *
 * @example
 * ```typescript
 * const { client, db, adapter } = await createTestLibSQLDb();
 * // Use adapter for PostgreSQL-style queries
 * await adapter.query("SELECT * FROM beads WHERE id = $1", ["bd-123"]);
 * // Use db for Drizzle queries
 * await db.query.agents.findMany();
 * ```
 */
export async function createTestLibSQLDb(): Promise<{
  client: Client;
  db: SwarmDb;
  adapter: DatabaseAdapter;
}> {
  const client = createClient({ url: ":memory:" });

  // Adapter with automatic $N → ? conversion, used by the shipped schema init.
  const adapter = createTestDatabaseAdapter(client);

  // ========================================================================
  // Real shipped schema (single source of truth)
  // ========================================================================
  // Streams: events, agents, messages, message_recipients, reservations,
  // locks, cursors, eval_records, swarm_contexts, decision_traces, entity_links.
  await createLibSQLStreamsSchema(adapter);

  // Memory: memories + FTS5 + vector index.
  await createLibSQLMemorySchema(client);

  // Hive: beads, dependencies, labels, comments, blocked/dirty caches,
  // sessions, and schema_version — via the production migration runner.
  const hive = createHiveAdapter(adapter, "test");
  await hive.runMigrations();

  // Wrap client with Drizzle
  const db = createDrizzleClient(client);

  return { client, db, adapter };
}
