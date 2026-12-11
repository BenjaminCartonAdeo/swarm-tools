/**
 * Beads Adapter - Factory for creating HiveAdapter instances
 *
 * This file implements the adapter pattern for beads event sourcing,
 * enabling dependency injection of the database.
 *
 * ## Design Pattern
 * - Accept DatabaseAdapter via factory parameter
 * - Return HiveAdapter interface
 * - Delegate to store.ts for event operations
 * - Delegate to projections.ts for queries
 * - No direct database access (all via adapter)
 *
 * ## Usage
 * ```typescript
 * import { createInMemorySwarmMailLibSQL } from 'swarm-mail';
 * import { createHiveAdapter } from 'swarm-mail';
 *
 * const swarmMail = await createInMemorySwarmMailLibSQL('my-project');
 * const db = await swarmMail.getDatabase();
 * const hive = createHiveAdapter(db, '/path/to/project');
 *
 * // Use the adapter
 * await hive.createCell(projectKey, { title: "Task", type: "task", priority: 2 });
 * const cell = await hive.getCell(projectKey, "cell-123");
 * ```
 *
 * The implementation is split by concern under `./adapter/`; this file is the
 * stable public surface and re-exports every symbol for existing importers.
 */

export { createHiveAdapter } from "./adapter/create.js";
