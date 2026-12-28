/**
 * P2 (plan §3.2) — leases, heartbeat, reaper and reconcile drift.
 *
 * A dispatched WorkUnit carries a lease; the reaper expires it into
 * `FAILED(lease_expired)` exactly once, and `swarm_reconcile` replays a blocked
 * CLOSING mission and reports/repairs projection drift.
 */
import { describe, expect, test } from "bun:test";
import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";
import { ensureWorkUnitSchema } from "../src/workunit/schema.js";
import {
  bindWorkUnit,
  getWorkUnit,
  heartbeatWorkUnit,
  reapExpiredLeases,
  renewWorkerLease,
  workUnitLeaseMs,
} from "../src/workunit/store/unit.js";
import { reserveWorkUnit } from "../src/workunit/store/reserve.js";
import { createMissionCommands } from "../src/workunit/commands.js";
import { setupWorkUnitRuntime } from "../src/workunit/ports.js";
import { executeSpec } from "../src/tools/proxy.js";
import type { SwarmxRuntime } from "../src/types.js";

const HOST = { hostInstanceId: "host-1", hostname: "test-host", pid: 1 };
const ACTOR = { kind: "coordinator" as const, sessionId: "session" };
const MISSION_PK = "mission-pk";

async function withDb(run: (db: DatabaseAdapter) => Promise<void>): Promise<void> {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  try {
    await ensureWorkUnitSchema(db);
    await run(db);
  } finally {
    await db.close?.();
  }
}

async function seedMission(
  db: DatabaseAdapter,
  { state = "OPEN", fence = 1, closeIntent = null, epicId = null }: {
    state?: string;
    fence?: number;
    closeIntent?: string | null;
    epicId?: string | null;
  } = {},
): Promise<void> {
  await db.query(
    `INSERT INTO swarmx_missions
       (id, project, session_id, mission_id, epic_id, state, fence, close_intent, created_at, updated_at)
     VALUES (?, 'p', 'session', 'mission', ?, ?, ?, ?, 0, 0)`,
    [MISSION_PK, epicId, state, fence, closeIntent],
  );
}

async function seedUnit(
  db: DatabaseAdapter,
  { id = "unit-1", cellId = "cell-1", state = "BOUND", fence = 2, leaseExpiresAt = null, updatedAt = 10, workerSession = null }: {
    id?: string;
    cellId?: string | null;
    state?: string;
    fence?: number;
    leaseExpiresAt?: number | null;
    updatedAt?: number;
    workerSession?: string | null;
  } = {},
): Promise<void> {
  await db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence,
        worker_agent, worker_session, lease_expires_at, heartbeat_at, created_at, updated_at)
     VALUES (?, 'p', ?, ?, ?, ?, 1, ?, ?, 'agent-1', ?, ?, 0, 0, ?)`,
    [id, MISSION_PK, `call-${id}`, cellId, `idem-${id}`, state, fence, workerSession, leaseExpiresAt, updatedAt],
  );
}

function reservation(overrides: Record<string, unknown> = {}) {
  return {
    project: "p",
    missionId: "mission",
    sessionId: "session",
    workerAgent: "agent-1",
    callId: "call-1",
    dispatchToken: "dispatch-1",
    cellId: "cell-1",
    budgetCharge: 1,
    idemKey: "idem-1",
    attemptNo: 1,
    ...overrides,
  };
}

async function projectionRow(db: DatabaseAdapter, cellId: string): Promise<Record<string, unknown> | null> {
  const result = await db.query("SELECT * FROM swarmx_cell_projection WHERE mission_pk = ? AND cell_id = ?", [
    MISSION_PK,
    cellId,
  ]);
  const row: unknown = result.rows[0];
  return typeof row === "object" && row !== null ? (row as Record<string, unknown>) : null;
}

describe("WorkUnit leases", () => {
  test("reserve stamps heartbeat_at and lease_expires_at", async () => {
    await withDb(async (db) => {
      await seedMission(db);
      const before = Date.now();
      const unit = await reserveWorkUnit(db, reservation());
      expect(unit.heartbeat_at).toBeGreaterThanOrEqual(before);
      expect(unit.lease_expires_at).toBe((unit.heartbeat_at as number) + workUnitLeaseMs());
    });
  });

  test("bind renews the lease of the reserved unit", async () => {
    await withDb(async (db) => {
      await seedMission(db);
      const reserved = await reserveWorkUnit(db, reservation());
      await db.query("UPDATE swarmx_work_units SET heartbeat_at = 1, lease_expires_at = 1 WHERE id = ?", [reserved.id]);
      const bound = await bindWorkUnit(db, {
        unitId: reserved.id,
        expectedState: "RESERVED",
        unitFence: reserved.fence,
        workerSessionId: "worker-session",
        workerAgent: "agent-1",
      });
      expect(bound.heartbeat_at).toBeGreaterThan(1);
      expect(bound.lease_expires_at).toBe((bound.heartbeat_at as number) + workUnitLeaseMs());
    });
  });

  test("heartbeat renews a bound unit's lease", async () => {
    await withDb(async (db) => {
      await seedMission(db);
      const reserved = await reserveWorkUnit(db, reservation());
      const bound = await bindWorkUnit(db, {
        unitId: reserved.id,
        expectedState: "RESERVED",
        unitFence: reserved.fence,
        workerSessionId: "worker-session",
        workerAgent: "agent-1",
      });
      await db.query("UPDATE swarmx_work_units SET heartbeat_at = 1, lease_expires_at = 1 WHERE id = ?", [bound.id]);
      const renewed = await heartbeatWorkUnit(db, {
        unitId: bound.id,
        unitFence: bound.fence,
        workerSessionId: "worker-session",
      });
      expect(renewed.heartbeat_at).toBeGreaterThan(1);
      expect(renewed.lease_expires_at).toBe((renewed.heartbeat_at as number) + workUnitLeaseMs());
    });
  });
});

describe("lease reaper", () => {
  test("expires an overdue lease to FAILED(lease_expired) exactly once", async () => {
    await withDb(async (db) => {
      await seedMission(db);
      await seedUnit(db, { leaseExpiresAt: Date.now() - 1_000 });
      const reaped = await reapExpiredLeases(db, { missionPk: MISSION_PK });
      expect(reaped.map((entry) => entry.unitId)).toEqual(["unit-1"]);
      const failed = await getWorkUnit(db, "unit-1");
      expect(failed?.state).toBe("FAILED");
      expect(failed?.reason_code).toBe("lease_expired");
      const fence = failed?.fence;
      const again = await reapExpiredLeases(db, { missionPk: MISSION_PK });
      expect(again).toEqual([]);
      expect((await getWorkUnit(db, "unit-1"))?.fence).toBe(fence);
    });
  });

  test("leaves a live lease alone", async () => {
    await withDb(async (db) => {
      await seedMission(db);
      await seedUnit(db, { leaseExpiresAt: Date.now() + 60_000 });
      expect(await reapExpiredLeases(db, { missionPk: MISSION_PK })).toEqual([]);
      expect((await getWorkUnit(db, "unit-1"))?.state).toBe("BOUND");
    });
  });

  test("worker activity renews an overdue lease, so a live worker is not reaped past the TTL", async () => {
    await withDb(async (db) => {
      await seedMission(db);
      await seedUnit(db, { leaseExpiresAt: Date.now() - 1_000, workerSession: "worker-session" });
      const renewed = await renewWorkerLease(db, { workerSessionId: "worker-session" });
      expect(renewed?.id).toBe("unit-1");
      expect(renewed?.lease_expires_at).toBe((renewed?.heartbeat_at as number) + workUnitLeaseMs());
      expect(await reapExpiredLeases(db, { missionPk: MISSION_PK })).toEqual([]);
      const unit = await getWorkUnit(db, "unit-1");
      expect(unit?.state).toBe("BOUND");
      expect(unit?.lease_expires_at).toBe(renewed?.lease_expires_at);
    });
  });

  test("renewal is scoped to the bound worker session and skips terminal units", async () => {
    await withDb(async (db) => {
      await seedMission(db);
      await seedUnit(db, { leaseExpiresAt: Date.now() - 1_000, workerSession: "worker-session" });
      expect(await renewWorkerLease(db, { workerSessionId: "other-session" })).toBeNull();
      await db.query("UPDATE swarmx_work_units SET state = 'SUBMITTED' WHERE id = 'unit-1'");
      expect(await renewWorkerLease(db, { workerSessionId: "worker-session" })).toBeNull();
    });
  });

  test("failTransient clears the lease so the reaper never emits lease_expired later", async () => {
    await withDb(async (db) => {
      await seedMission(db);
      await seedUnit(db, { leaseExpiresAt: Date.now() - 1_000, workerSession: "worker-session" });
      await db.query(
        `INSERT INTO swarmx_locks (name, token, owner_session, fence, acquired_at)
         VALUES ('build:p', 'call-unit-1', 'session', 1, ?)`,
        [Date.now()],
      );
      const commands = createMissionCommands(db, { host: HOST });
      const before = Date.now();
      const failed = await commands.failTransient(ACTOR, {
        unitId: "unit-1",
        fence: 2,
        failureClass: "transient",
        reason: "provider.go-active 429",
      });
      expect(failed).toMatchObject({
        state: "FAILED",
        fence: 3,
        reason_code: "dispatch_failed",
        lease_expires_at: null,
        heartbeat_at: null,
      });
      expect(JSON.parse(failed.error_json ?? "{}")).toMatchObject({
        failure_class: "transient",
        reason: "provider.go-active 429",
      });
      expect(failed.updated_at as number).toBeGreaterThanOrEqual(before);

      // Twenty hours later, the reaper still has nothing to expire.
      expect(await reapExpiredLeases(db, { missionPk: MISSION_PK, now: Date.now() + 20 * 3600_000 })).toEqual([]);
      const events = await db.query<{ code: string }>(
        "SELECT code FROM swarmx_events WHERE unit_id = 'unit-1' ORDER BY at",
      );
      expect(events.rows.map((row) => row.code)).toEqual(["dispatch_failed"]);
      const locks = await db.query("SELECT name FROM swarmx_locks WHERE token = 'call-unit-1'");
      expect(locks.rows).toHaveLength(0);
    });
  });

  test("failEnvironmentBlocked records zero retry and enforces the CAS fence", async () => {
    await withDb(async (db) => {
      await seedMission(db);
      await seedUnit(db, { leaseExpiresAt: Date.now() + 60_000, workerSession: "worker-session" });
      const commands = createMissionCommands(db, { host: HOST });
      await expect(
        commands.failEnvironmentBlocked(ACTOR, {
          unitId: "unit-1",
          fence: 1,
          reason: "Artifactory 401",
          environment: "artifactory",
        }),
      ).rejects.toThrow();
      const failed = await commands.failEnvironmentBlocked(ACTOR, {
        unitId: "unit-1",
        fence: 2,
        reason: "Artifactory 401",
        environment: "artifactory",
      });
      expect(failed).toMatchObject({ state: "FAILED", fence: 3, reason_code: "dispatch_failed", lease_expires_at: null });
      expect(JSON.parse(failed.error_json ?? "{}")).toMatchObject({
        failure_class: "environment_blocked",
        environment: "artifactory",
        retry: 0,
      });
      const units = await db.query<{ count: number }>("SELECT COUNT(id) AS count FROM swarmx_work_units");
      expect(Number(units.rows[0]?.count)).toBe(1);
      expect(await reapExpiredLeases(db, { missionPk: MISSION_PK, now: Date.now() + 20 * 3600_000 })).toEqual([]);
    });
  });

  test("a tool call from a worker session renews the lease before dispatch", async () => {
    await withDb(async (db) => {
      await seedMission(db);
      await seedUnit(db, { leaseExpiresAt: Date.now() - 1_000, workerSession: "worker-session" });
      const runtime: SwarmxRuntime = { runTool: async () => ({}), workUnit: await setupWorkUnitRuntime(db) };
      let leaseAtDispatch: number | null = null;
      await executeSpec(
        { name: "swarm_probe", description: "", inputSchema: {}, kind: "local", status: "active" },
        runtime,
        {},
        { sessionID: "worker-session", agent: "worker", messageID: "msg-1", id: "call-1" },
        async () => {},
        async () => {
          leaseAtDispatch = (await getWorkUnit(db, "unit-1"))?.lease_expires_at ?? null;
          return { output: {} };
        },
      );
      expect(leaseAtDispatch).toBeGreaterThan(Date.now());
      expect(await reapExpiredLeases(db, { missionPk: MISSION_PK })).toEqual([]);
      expect((await getWorkUnit(db, "unit-1"))?.state).toBe("BOUND");
    });
  });
});

describe("swarm_reconcile mission report", () => {
  test("projection drift is reported without repair, then repaired", async () => {
    await withDb(async (db) => {
      await seedMission(db);
      await seedUnit(db, { state: "DONE", fence: 5 });
      await db.query(
        `INSERT INTO swarmx_cell_projection (mission_pk, cell_id, state, reason_code, updated_at)
         VALUES (?, 'cell-1', 'in_progress', NULL, 1)`,
        [MISSION_PK],
      );
      const commands = createMissionCommands(db, { host: HOST });
      // Repair is destructive, so it is never the default: bare calls only report.
      const defaulted = await commands.reconcileMission(ACTOR, { missionPk: MISSION_PK });
      expect(defaulted.projection.mode).toBe("report");
      expect(defaulted.projection.repaired).toBe(false);
      expect(defaulted.projection.drift.map((entry) => entry.cellId)).toEqual(["cell-1"]);

      const report = await commands.reconcileMission(ACTOR, { missionPk: MISSION_PK, mode: "report" });
      expect(report.projection.mode).toBe("report");
      expect(report.projection.drift.map((entry) => entry.cellId)).toEqual(["cell-1"]);
      expect((await projectionRow(db, "cell-1"))?.state).toBe("in_progress");

      const repaired = await commands.reconcileMission(ACTOR, { missionPk: MISSION_PK, mode: "repair" });
      expect(repaired.projection.drift).toEqual([]);
      expect((await projectionRow(db, "cell-1"))?.state).toBe("done");
    });
  });

  test("replays a blocked CLOSING mission after reaping its expired lease", async () => {
    await withDb(async (db) => {
      await seedMission(db, { state: "CLOSING", closeIntent: "finish" });
      await seedUnit(db, { leaseExpiresAt: Date.now() - 1_000 });
      const commands = createMissionCommands(db, { host: HOST });
      const report = await commands.reconcileMission(ACTOR, { missionPk: MISSION_PK });
      expect(report.leases.map((entry) => entry.unitId)).toEqual(["unit-1"]);
      expect(report.mission.stateBefore).toBe("CLOSING");
      expect(report.mission.stateAfter).not.toBe("CLOSING");
      expect((await getWorkUnit(db, "unit-1"))?.state).toBe("FAILED");
    });
  });
});
