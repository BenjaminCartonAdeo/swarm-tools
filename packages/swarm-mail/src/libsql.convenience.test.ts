/**
 * LibSQL Convenience Layer Tests
 *
 * Tests for simplified libSQL API - parallel to pglite.ts convenience layer.
 * Provides singleton management and simple factory for libSQL users.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SwarmMailAdapter } from "./types/adapter.js";
import {
  closeAllSwarmMailLibSQL,
  closeSwarmMailLibSQL,
  createInMemorySwarmMailLibSQL,
  getProjectTempDirName,
  getSwarmMailLibSQL,
  hashProjectPath,
} from "./libsql.convenience.js";

/**
 * Shared in-memory instance for tests that just need a working database.
 */
let sharedInstance: SwarmMailAdapter;

beforeAll(async () => {
  sharedInstance = await createInMemorySwarmMailLibSQL("shared-test");
});

afterAll(async () => {
  await sharedInstance.close();
  await closeAllSwarmMailLibSQL();
});

describe("libSQL convenience layer", () => {
  describe("createInMemorySwarmMailLibSQL", () => {
    test("creates working adapter", async () => {
      const adapter = await createInMemorySwarmMailLibSQL("test-basic");
      
      // Should be able to register agent
      const result = await adapter.registerAgent("test-proj", "agent-1");
      expect(result.agent_name).toBe("agent-1");
      
      await adapter.close();
    });

    test("creates isolated instances", async () => {
      const adapter1 = await createInMemorySwarmMailLibSQL("test-isolated-1");
      const adapter2 = await createInMemorySwarmMailLibSQL("test-isolated-2");
      
      await adapter1.registerAgent("proj-1", "agent-1");
      
      // adapter2 should not see agent-1
      const agents = await adapter2.getAgents("proj-1");
      expect(agents).toHaveLength(0);
      
      await adapter1.close();
      await adapter2.close();
    });
  });

  describe("getSwarmMailLibSQL", () => {
    const testProjectPath = join(tmpdir(), `test-libsql-${Date.now()}`);

    afterAll(() => {
      // Clean up test database
      if (existsSync(testProjectPath)) {
        rmSync(testProjectPath, { recursive: true, force: true });
      }
    });

    test("creates file-based database", async () => {
      const adapter = await getSwarmMailLibSQL(testProjectPath);
      
      // Verify it works
      const result = await adapter.registerAgent(testProjectPath, "agent-file");
      expect(result.agent_name).toBe("agent-file");
      
      await closeSwarmMailLibSQL(testProjectPath);
    });

    test("self-heals when a caller closed the cached adapter directly", async () => {
      // RED: before the fix, the cached instance/db stayed in the cache after
      // adapter.close(), so the next getter returned a CLIENT_CLOSED adapter.
      const testPath = join(tmpdir(), `test-heal-${Date.now()}`);

      const first = await getSwarmMailLibSQL(testPath);
      const firstDb = await first.getDatabase();

      // Simulate a test/caller bypassing closeSwarmMailLibSQL
      await first.close();
      expect(firstDb.isClosed?.()).toBe(true);

      const second = await getSwarmMailLibSQL(testPath);
      expect(second).not.toBe(first);

      const secondDb = await second.getDatabase();
      expect(secondDb.isClosed?.()).toBe(false);

      // The recreated adapter must actually be usable
      const result = await second.registerAgent(testPath, "agent-healed");
      expect(result.agent_name).toBe("agent-healed");

      await closeSwarmMailLibSQL(testPath);
      rmSync(testPath, { recursive: true, force: true });
    });

    test("returns singleton for same path", async () => {
      const adapter1 = await getSwarmMailLibSQL(testProjectPath);
      const adapter2 = await getSwarmMailLibSQL(testProjectPath);
      
      // Should be same instance
      expect(adapter1).toBe(adapter2);
      
      await closeSwarmMailLibSQL(testProjectPath);
    });

    test("persists data across sessions", async () => {
      const testPath = join(tmpdir(), `test-persist-${Date.now()}`);
      
      // Session 1: Create data
      const adapter1 = await getSwarmMailLibSQL(testPath);
      await adapter1.registerAgent(testPath, "agent-persist");
      await closeSwarmMailLibSQL(testPath);
      
      // Session 2: Read data
      const adapter2 = await getSwarmMailLibSQL(testPath);
      const agents = await adapter2.getAgents(testPath);
      expect(agents).toHaveLength(1);
      expect(agents[0].name).toBe("agent-persist");
      
      await closeSwarmMailLibSQL(testPath);
      rmSync(testPath, { recursive: true, force: true });
    });
  });

  describe("closeSwarmMailLibSQL", () => {
    test("closes specific instance", async () => {
      const testPath = join(tmpdir(), `test-close-${Date.now()}`);
      
      const adapter = await getSwarmMailLibSQL(testPath);
      await closeSwarmMailLibSQL(testPath);
      
      // Should get new instance
      const adapter2 = await getSwarmMailLibSQL(testPath);
      expect(adapter2).not.toBe(adapter);
      
      await closeSwarmMailLibSQL(testPath);
      rmSync(testPath, { recursive: true, force: true });
    });
  });

  describe("closeAllSwarmMailLibSQL", () => {
    test("closes all instances", async () => {
      const path1 = join(tmpdir(), `test-close-all-1-${Date.now()}`);
      const path2 = join(tmpdir(), `test-close-all-2-${Date.now()}`);
      
      await getSwarmMailLibSQL(path1);
      await getSwarmMailLibSQL(path2);
      
      await closeAllSwarmMailLibSQL();
      
      // Cleanup
      rmSync(path1, { recursive: true, force: true });
      rmSync(path2, { recursive: true, force: true });
    });
  });

  describe("with shared instance", () => {
    test("health check works", async () => {
      const health = await sharedInstance.healthCheck({});
      expect(health.connected).toBe(true);
    });

    test("can store and retrieve events", async () => {
      const event = {
        type: "test_event" as const,
        project_key: "test-proj",
        timestamp: Date.now(),
        data: { message: "test" },
      };

      const result = await sharedInstance.appendEvent(event);
      expect(result.id).toBeGreaterThan(0);
      
      const events = await sharedInstance.readEvents({
        projectKey: "test-proj",
      });
      
      expect(events.length).toBeGreaterThan(0);
    });
  });

  describe("foreign key constraints", () => {
    test("FK constraints are enforced on connection initialization", async () => {
      // Create an isolated test instance
      const adapter = await createInMemorySwarmMailLibSQL("fk-test");
      const db = await adapter.getDatabase();

      // Verify FK constraints are enabled via PRAGMA
      // NOTE: libSQL enables FK by default, but we set it explicitly for:
      // - Defensive programming (guards against future changes)
      // - Self-documenting code (explicit contract)
      // - Consistency with standard SQLite patterns
      const pragmaResult = await db.query("PRAGMA foreign_keys");
      expect(pragmaResult.rows[0]).toHaveProperty("foreign_keys", 1);

      await adapter.close();
    });

    test("FK violations are prevented to avoid orphaned references", async () => {
      // This test validates the fix for the 208 orphaned message_recipients
      // found in the database integrity audit
      const adapter = await createInMemorySwarmMailLibSQL("fk-violation-test");
      const db = await adapter.getDatabase();

      // Create parent and child tables with FK relationship
      await db.exec(`
        CREATE TABLE parent_test (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL
        )
      `);

      await db.exec(`
        CREATE TABLE child_test (
          id INTEGER PRIMARY KEY,
          parent_id INTEGER NOT NULL,
          value TEXT,
          FOREIGN KEY (parent_id) REFERENCES parent_test(id)
        )
      `);

      // Insert a valid parent
      await db.exec("INSERT INTO parent_test (id, name) VALUES (1, 'parent1')");

      // Attempt to insert child with INVALID FK reference (parent_id=999 doesn't exist)
      // This MUST fail to prevent orphaned references
      let caughtError = false;
      try {
        await db.exec("INSERT INTO child_test (id, parent_id, value) VALUES (1, 999, 'orphan')");
      } catch (error) {
        caughtError = true;
        // Verify it's a FK constraint violation
        expect(error).toBeDefined();
        expect(String(error)).toMatch(/foreign key constraint/i);
      }

      // CRITICAL: FK violation MUST be caught
      // This prevents future orphaned references in production
      expect(caughtError).toBe(true);

      await adapter.close();
    });
  });

  describe("project identity hashing", () => {
    const identity = "/repo/main";

    test("two worktree paths with the same identity map to one hash", () => {
      const worktreeA = "/repo/feature-a";
      const worktreeB = "/repo/feature-b";

      expect(hashProjectPath(worktreeA, identity)).toBe(
        hashProjectPath(worktreeB, identity),
      );
    });

    test("unrelated identities do not collide", () => {
      const projectPath = "/repo/feature-a";

      expect(hashProjectPath(projectPath, identity)).not.toBe(
        hashProjectPath(projectPath, "/repo/other"),
      );
    });

    test("worktree paths without identity keep distinct hashes (fallback)", () => {
      expect(hashProjectPath("/repo/feature-a")).not.toBe(
        hashProjectPath("/repo/feature-b"),
      );
    });

    test("path-only fallback preserves the legacy hash", () => {
      const projectPath = "/repo/legacy-project";
      const legacyHash = createHash("sha256")
        .update(projectPath)
        .digest("hex")
        .slice(0, 8);

      // Existing databases live under this hash - it must never change.
      expect(hashProjectPath(projectPath)).toBe(legacyHash);
      expect(hashProjectPath(projectPath, undefined)).toBe(legacyHash);
      expect(hashProjectPath(projectPath, "   ")).toBe(legacyHash);
    });

    test("identity is trimmed before hashing", () => {
      expect(hashProjectPath("/repo/feature-a", "  /repo/main  ")).toBe(
        hashProjectPath("/repo/feature-a", identity),
      );
    });

    test("getProjectTempDirName shares one directory across worktrees", () => {
      const dirA = getProjectTempDirName("/repo/feature-a", identity);
      const dirB = getProjectTempDirName("/repo/feature-b", identity);

      expect(dirA).toBe(dirB);
      expect(dirA.startsWith("opencode-main-")).toBe(true);
    });

    test("getProjectTempDirName keeps the legacy path-keyed name", () => {
      const dir = getProjectTempDirName("/repo/my-project");

      expect(dir.startsWith("opencode-my-project-")).toBe(true);
      expect(dir.endsWith(hashProjectPath("/repo/my-project"))).toBe(true);
    });
  });
});
