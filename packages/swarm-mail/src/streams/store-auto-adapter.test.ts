/**
 * Test auto-adapter resolution (the fix for removing getDatabase() requirement)
 *
 * This test verifies that store functions work WITHOUT passing explicit dbOverride.
 * This was the bug: functions threw "dbOverride parameter is required" error.
 *
 * The contract being tested is process-global: resolution goes through
 * `process.env.SWARM_DB_PATH` and a module-level adapter cache. Each test owns
 * its own database file, and the describe runs `serial` so one test's
 * `closeAndClearAdapterCache()` cannot close an adapter another test is using.
 */
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createEvent } from "./events";
import { appendEvent, closeAndClearAdapterCache, getOrCreateAdapter } from "./store";
import { createTestDatabasePath, removeTestDatabasePath } from "../test-utils/test-db.js";

describe.serial("Store Auto-Adapter Resolution", () => {
  let previousDbPath: string | undefined;

  beforeAll(() => {
    previousDbPath = process.env.SWARM_DB_PATH;
  });

  afterAll(() => {
    if (previousDbPath === undefined) delete process.env.SWARM_DB_PATH;
    else process.env.SWARM_DB_PATH = previousDbPath;
  });

  /** Each test owns a fresh database file and points the auto-adapter at it. */
  async function createTestDb() {
    const dbPath = await createTestDatabasePath("swarm-store-adapter-test");
    process.env.SWARM_DB_PATH = dbPath;

    const cleanup = async () => {
      await closeAndClearAdapterCache();
      await removeTestDatabasePath(dbPath);
      await rm(dirname(dbPath), { recursive: true, force: true });
      if (previousDbPath === undefined) delete process.env.SWARM_DB_PATH;
      else process.env.SWARM_DB_PATH = previousDbPath;
    };

    return { dbPath, cleanup };
  }

  it("appendEvent works WITHOUT explicit dbOverride", async () => {
    const { cleanup } = await createTestDb();

    try {
      const event = createEvent("agent_registered", {
        project_key: "test-project",
        agent_name: "TestAgent",
        program: "opencode",
        model: "claude-sonnet-4",
      });

      // This was throwing before the fix:
      // "dbOverride parameter is required for this function"
      const result = await appendEvent(event, "/tmp/test");

      expect(result.id).toBeDefined();
      expect(result.sequence).toBeDefined();
      expect(result.type).toBe("agent_registered");
    } finally {
      await cleanup();
    }
  });

  it("second call reuses cached adapter", async () => {
    const { cleanup } = await createTestDb();

    try {
      const event1 = createEvent("agent_registered", {
        project_key: "test-project",
        agent_name: "Agent1",
        program: "opencode",
        model: "claude-sonnet-4",
      });

      const event2 = createEvent("agent_registered", {
        project_key: "test-project",
        agent_name: "Agent2",
        program: "opencode",
        model: "claude-sonnet-4",
      });

      // Both calls use same adapter (cached)
      const result1 = await appendEvent(event1, "/tmp/test");
      const result2 = await appendEvent(event2, "/tmp/test");

      // Sequence should increment (proving same DB)
      expect(result2.sequence).toBe(result1.sequence + 1);
    } finally {
      await cleanup();
    }
  });

  it("closes cached adapters before clearing the cache", async () => {
    const { cleanup } = await createTestDb();

    try {
      const first = await getOrCreateAdapter();
      await closeAndClearAdapterCache();

      await expect(first.query("SELECT 1")).rejects.toThrow(/closed|CLOSED/i);

      const second = await getOrCreateAdapter();
      expect(second).not.toBe(first);
    } finally {
      await cleanup();
    }
  });
});
