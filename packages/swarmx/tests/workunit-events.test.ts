import { describe, expect, test } from "bun:test";
import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";
import {
  ensureWorkUnitSchema,
  LEGAL_WORK_UNIT_TRANSITIONS,
  type SwarmxEvent,
  type WorkUnitState,
} from "../src/workunit/schema.js";
import { transitionWorkUnit, transitionReasonCodes } from "../src/workunit/store/transitions.js";
import { beginReviewWorkUnit, bindWorkUnit, startPublishing, submitWorkUnit } from "../src/workunit/store/unit.js";
import { blockReview } from "../src/workunit/store/review.js";
import { finalizeAfterEffect } from "../src/workunit/store/effects.js";

async function withDb(run: (db: DatabaseAdapter) => Promise<void>): Promise<void> {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  try {
    await ensureWorkUnitSchema(db);
    await run(db);
  } finally {
    await db.close?.();
  }
}

async function columnNames(db: DatabaseAdapter, table: string): Promise<string[]> {
  const result = await db.query<{ name: string }>(`PRAGMA table_info(${table})`);
  return result.rows.map((row) => row.name);
}

async function columnInfo(db: DatabaseAdapter, table: string, column: string) {
  const result = await db.query<{ name: string; notnull: number }>(`PRAGMA table_info(${table})`);
  return result.rows.find((row) => row.name === column);
}

async function tableNames(db: DatabaseAdapter): Promise<string[]> {
  const result = await db.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'swarmx_%'",
  );
  return result.rows.map((row) => row.name);
}

async function seedUnit(db: DatabaseAdapter, id: string, state: WorkUnitState, fence = 1): Promise<void> {
  await db.query(
    `INSERT INTO swarmx_missions (id, project, session_id, mission_id, state, fence, created_at, updated_at)
     VALUES ('m-${id}', 'p', 's-${id}', 'mission-${id}', 'OPEN', 1, 0, 0)`,
  );
  await db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, created_at, updated_at)
     VALUES ('${id}', 'p', 'm-${id}', 'call-${id}', 'cell-${id}', 'idem-${id}', 1, '${state}', ${fence}, 0, 0)`,
  );
}

function parsePayload(event: SwarmxEvent): Record<string, unknown> {
  return JSON.parse(event.payload_json ?? "{}") as Record<string, unknown>;
}

async function seedEffect(
  db: DatabaseAdapter,
  unitId: string,
  unitFence: number,
  kind: "backend_complete" | "backend_feedback",
): Promise<void> {
  await db.query(
    `INSERT INTO swarmx_effects (effect_id, unit_id, kind, mandatory, unit_fence, state, request_json, updated_at)
     VALUES (?, ?, ?, 1, ?, 'succeeded', '{}', 0)
     ON CONFLICT DO NOTHING`,
    [`ef-${unitId}-${kind}`, unitId, kind, unitFence],
  );
}

describe("P0 schema: event ledger and additive columns", () => {
  test("swarmx_events carries the ledger columns and the additive columns are nullable", async () => {
    await withDb(async (db) => {
      expect(await columnNames(db, "swarmx_events")).toEqual([
        "event_id",
        "mission_pk",
        "unit_id",
        "cell_id",
        "type",
        "code",
        "actor",
        "payload_json",
        "at",
        "correlation_id",
      ]);
      for (const column of ["reason_code", "lease_expires_at", "heartbeat_at", "completion_source", "protocol_mode"]) {
        expect(await columnInfo(db, "swarmx_work_units", column)).toMatchObject({ name: column, notnull: 0 });
      }
      for (const column of ["repo_identity", "outcome", "close_grace_ms"]) {
        expect(await columnInfo(db, "swarmx_missions", column)).toMatchObject({ name: column, notnull: 0 });
      }
    });
  });

  test("workspace path, waiver and checkpoint shells exist", async () => {
    await withDb(async (db) => {
      const tables = await tableNames(db);
      expect(tables).toEqual(
        expect.arrayContaining([
          "swarmx_events",
          "swarmx_workspace_paths",
          "swarmx_waivers",
          "swarmx_checkpoints",
        ]),
      );
    });
  });

  test("a legacy database upgrades additively and keeps its rows", async () => {
    const db = await createLibSQLAdapter({ url: ":memory:" });
    try {
      await db.exec(`CREATE TABLE swarmx_missions (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, session_id TEXT NOT NULL, mission_id TEXT NOT NULL,
        state TEXT NOT NULL, fence INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
      await db.exec(`CREATE TABLE swarmx_work_units (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, mission_pk TEXT NOT NULL, call_id TEXT NOT NULL, cell_id TEXT,
        idem_key TEXT NOT NULL, attempt_no INTEGER NOT NULL, state TEXT NOT NULL, fence INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
      await db.query(
        "INSERT INTO swarmx_missions (id, project, session_id, mission_id, state, fence, created_at, updated_at) VALUES ('m', 'p', 's', 'mid', 'OPEN', 0, 1, 1)",
      );
      await db.query(
        "INSERT INTO swarmx_work_units (id, project, mission_pk, call_id, idem_key, attempt_no, state, fence, created_at, updated_at) VALUES ('u', 'p', 'm', 'c', 'i', 1, 'RESERVED', 0, 1, 1)",
      );

      await ensureWorkUnitSchema(db);
      await ensureWorkUnitSchema(db);

      expect(await columnNames(db, "swarmx_work_units")).toEqual(
        expect.arrayContaining(["reason_code", "lease_expires_at", "heartbeat_at", "completion_source", "protocol_mode"]),
      );
      expect(await columnNames(db, "swarmx_missions")).toEqual(
        expect.arrayContaining(["repo_identity", "outcome", "close_grace_ms"]),
      );
      expect(await columnNames(db, "swarmx_events")).toContain("event_id");
      const missions = await db.query("SELECT id, repo_identity FROM swarmx_missions");
      expect(missions.rows).toEqual([{ id: "m", repo_identity: null }]);
      const units = await db.query("SELECT id, reason_code FROM swarmx_work_units");
      expect(units.rows).toEqual([{ id: "u", reason_code: null }]);
    } finally {
      await db.close?.();
    }
  });
});

describe("P0 event ledger: one event per WorkUnit transition", () => {
  test("every legal transition has a closed reason code", () => {
    const legal = Object.entries(LEGAL_WORK_UNIT_TRANSITIONS).flatMap(([from, targets]) =>
      (targets as readonly WorkUnitState[]).map((to) => `${from}->${to}`),
    );
    expect(Object.keys(transitionReasonCodes).sort()).toEqual(legal.sort());
    expect(Object.values(transitionReasonCodes).every((code) => typeof code === "string" && code.length > 0)).toBe(true);
  });

  test("a transition appends exactly one ledger event and records reason_code", async () => {
    await withDb(async (db) => {
      await seedUnit(db, "u1", "RESERVED", 4);

      const bound = await transitionWorkUnit(db, {
        unitId: "u1",
        expectedState: "RESERVED",
        unitFence: 4,
        nextState: "BOUND",
        patch: { kind: "bind", workerSession: "ses-worker", workerAgent: "agent-1" },
      });
      expect(bound.reason_code).toBe("worker_bound");
      expect(bound.fence).toBe(5);

      const events = await db.query<SwarmxEvent>("SELECT * FROM swarmx_events ORDER BY rowid");
      expect(events.rows).toHaveLength(1);
      const event = events.rows[0] as SwarmxEvent;
      expect(event.event_id).toBe("wu:u1:5");
      expect(event.mission_pk).toBe("m-u1");
      expect(event.unit_id).toBe("u1");
      expect(event.cell_id).toBe("cell-u1");
      expect(event.type).toBe("work_unit_transition");
      expect(event.code).toBe("worker_bound");
      expect(event.actor).toBe("worker");
      expect(event.correlation_id).toBe("call-u1");
      expect(typeof event.at).toBe("number");
      expect(parsePayload(event)).toMatchObject({
        from: "RESERVED",
        to: "BOUND",
        fence: 5,
        patch: "bind",
        worker_session: "ses-worker",
      });
    });
  });

  test("each transition gets its own event; cancelled units keep the free-text reason in the payload", async () => {
    await withDb(async (db) => {
      await seedUnit(db, "u1", "RESERVED", 1);
      await transitionWorkUnit(db, {
        unitId: "u1",
        expectedState: "RESERVED",
        unitFence: 1,
        nextState: "BOUND",
        patch: { kind: "bind", workerSession: "ses-worker", workerAgent: "agent-1" },
      });
      const cancelled = await transitionWorkUnit(db, {
        unitId: "u1",
        expectedState: "BOUND",
        unitFence: 2,
        nextState: "CANCELLED",
        patch: { kind: "cancel", reason: "worker died" },
      });
      expect(cancelled.reason_code).toBe("unit_cancelled");
      expect(cancelled.reason).toBe("worker died");

      const events = await db.query<SwarmxEvent>("SELECT * FROM swarmx_events ORDER BY rowid");
      expect(events.rows.map((event) => event.code)).toEqual(["worker_bound", "unit_cancelled"]);
      expect(events.rows.map((event) => event.event_id)).toEqual(["wu:u1:2", "wu:u1:3"]);
      expect(parsePayload(events.rows[1] as SwarmxEvent)).toMatchObject({
        from: "BOUND",
        to: "CANCELLED",
        reason: "worker died",
      });
    });
  });

  test("a fenced or illegal transition appends no event", async () => {
    await withDb(async (db) => {
      await seedUnit(db, "u1", "RESERVED", 1);
      await expect(
        transitionWorkUnit(db, {
          unitId: "u1",
          expectedState: "RESERVED",
          unitFence: 99,
          nextState: "BOUND",
          patch: { kind: "bind", workerSession: "s", workerAgent: "a" },
        }),
      ).rejects.toThrow();
      await expect(
        transitionWorkUnit(db, {
          unitId: "u1",
          expectedState: "RESERVED",
          unitFence: 1,
          nextState: "DONE",
          patch: { kind: "finalize" },
        }),
      ).rejects.toThrow();
      const events = await db.query("SELECT * FROM swarmx_events");
      expect(events.rows).toHaveLength(0);
    });
  });

  test("review transitions are attributed to the reviewer", async () => {
    await withDb(async (db) => {
      await seedUnit(db, "u1", "SUBMITTED", 2);
      await transitionWorkUnit(db, {
        unitId: "u1",
        expectedState: "SUBMITTED",
        unitFence: 2,
        nextState: "IN_REVIEW",
        patch: { kind: "begin_review", reviewBy: "reviewer-1", reviewDiffHash: "diff" },
      });
      const approved = await transitionWorkUnit(db, {
        unitId: "u1",
        expectedState: "IN_REVIEW",
        unitFence: 3,
        nextState: "APPROVED",
        patch: { kind: "approve", reviewVerdict: "approved" },
      });
      expect(approved.reason_code).toBe("review_approved");
      const events = await db.query<SwarmxEvent>("SELECT * FROM swarmx_events ORDER BY rowid");
      expect(events.rows.map((event) => event.code)).toEqual(["review_started", "review_approved"]);
      expect(events.rows.map((event) => event.actor)).toEqual(["reviewer", "reviewer"]);
      expect(parsePayload(events.rows[1] as SwarmxEvent)).toMatchObject({ review_by: "reviewer-1" });
    });
  });
});

describe("P0 event ledger: every writer goes through the transition primitive", () => {
  test("bind, submit, startPublishing and finalize each write their ledger event", async () => {
    await withDb(async (db) => {
      await seedUnit(db, "u-1", "RESERVED", 1);
      await db.query("UPDATE swarmx_work_units SET worker_agent = ? WHERE id = ?", ["swarm-worker", "u-1"]);
      const bound = await bindWorkUnit(db, {
        unitId: "u-1", expectedState: "RESERVED", unitFence: 1,
        workerSessionId: "s-w", workerAgent: "swarm-worker",
      });
      expect(bound.state).toBe("BOUND");
      const submitted = await submitWorkUnit(db, {
        unitId: "u-1", workerSessionId: "s-w",
        evidenceHash: "h1", diffHash: "d1", evidenceJson: '{"ok":true}',
      });
      expect(submitted.state).toBe("SUBMITTED");
      await db.query("UPDATE swarmx_work_units SET state = 'APPROVED', review_by = 's-r' WHERE id = ?", ["u-1"]);
      const publishing = await startPublishing(db, { unitId: "u-1", unitFence: Number(submitted.fence) });
      expect(publishing.state).toBe("PUBLISHING");
      await seedEffect(db, "u-1", publishing.fence, "backend_complete");
      const done = await finalizeAfterEffect(
        db, { unitId: "u-1", unitFence: Number(publishing.fence) }, "PUBLISHING", "DONE", "backend_complete",
      );
      expect(done.state).toBe("DONE");
      const events = await db.query<SwarmxEvent>(
        "SELECT code, actor FROM swarmx_events WHERE unit_id = ? ORDER BY at, rowid",
        ["u-1"],
      );
      expect(events.rows.map((event) => event.code)).toEqual([
        "worker_bound",
        "worker_submitted",
        "publish_started",
        "publish_finalized",
      ]);
    });
  });

  test("a failed event insert is healed by the identical replay", async () => {
    await withDb(async (db) => {
      await seedUnit(db, "u-2", "BOUND", 1);
      await db.query("UPDATE swarmx_work_units SET worker_session = ? WHERE id = ?", ["s-w", "u-2"]);
      const originalQuery = db.query.bind(db);
      let failOnce = true;
      db.query = (async (sql: string, params?: unknown[]) => {
        if (failOnce && sql.includes("INSERT INTO swarmx_events")) {
          failOnce = false;
          throw new Error("disk full");
        }
        return originalQuery(sql, params);
      }) as typeof db.query;
      const input = { unitId: "u-2", workerSessionId: "s-w", evidenceHash: "h", diffHash: "d", evidenceJson: "{}" };
      await expect(submitWorkUnit(db, input)).rejects.toThrow("disk full");
      const replayed = await submitWorkUnit(db, input);
      expect(replayed.state).toBe("SUBMITTED");
      const events = await db.query<{ code: string }>("SELECT code FROM swarmx_events WHERE unit_id = ?", ["u-2"]);
      expect(events.rows.map((event) => event.code)).toEqual(["worker_submitted"]);
    });
  });

  test("a replay of bind repairs a missing ledger event", async () => {
    await withDb(async (db) => {
      await seedUnit(db, "u-bind-heal", "BOUND", 2);
      await db.query(
        "UPDATE swarmx_work_units SET worker_session = ?, worker_agent = ? WHERE id = ?",
        ["s-w", "swarm-worker", "u-bind-heal"],
      );
      await db.query("DELETE FROM swarmx_events WHERE unit_id = ?", ["u-bind-heal"]);

      const replayed = await bindWorkUnit(db, {
        unitId: "u-bind-heal",
        expectedState: "RESERVED",
        unitFence: 1,
        workerSessionId: "s-w",
        workerAgent: "swarm-worker",
      });
      expect(replayed.state).toBe("BOUND");

      const events = await db.query<{ code: string }>(
        "SELECT code FROM swarmx_events WHERE unit_id = ?", ["u-bind-heal"],
      );
      expect(events.rows.map((event) => event.code)).toEqual(["worker_bound"]);

      await bindWorkUnit(db, {
        unitId: "u-bind-heal",
        expectedState: "RESERVED",
        unitFence: 1,
        workerSessionId: "s-w",
        workerAgent: "swarm-worker",
      });
      const replayEvents = await db.query<{ code: string }>(
        "SELECT code FROM swarmx_events WHERE unit_id = ?", ["u-bind-heal"],
      );
      expect(replayEvents.rows.map((event) => event.code)).toEqual(["worker_bound"]);
    });
  });

  test("startPublishing adopts a concurrent terminal transition", async () => {
    await withDb(async (db) => {
      await seedUnit(db, "u-terminal", "APPROVED", 1);
      await transitionWorkUnit(db, {
        unitId: "u-terminal",
        expectedState: "APPROVED",
        unitFence: 1,
        nextState: "CANCELLED",
        patch: { kind: "cancel", reason: "mission_closed" },
      });

      const adopted = await startPublishing(db, { unitId: "u-terminal", unitFence: 1 });
      expect(adopted.state).toBe("CANCELLED");
      const events = await db.query<{ code: string }>(
        "SELECT code FROM swarmx_events WHERE unit_id = ? ORDER BY at, rowid", ["u-terminal"],
      );
      expect(events.rows.map((event) => event.code)).toEqual(["unit_cancelled"]);
    });
  });

  test("replaying startPublishing or blockReview does not duplicate the event", async () => {
    await withDb(async (db) => {
      await seedUnit(db, "u-3", "APPROVED", 1);
      const first = await startPublishing(db, { unitId: "u-3", unitFence: 1 });
      const replay = await startPublishing(db, { unitId: "u-3", unitFence: 1 });
      expect(replay.fence).toBe(first.fence);
      const events = await db.query<{ code: string }>("SELECT code FROM swarmx_events WHERE unit_id = ?", ["u-3"]);
      expect(events.rows.map((event) => event.code)).toEqual(["publish_started"]);

      await seedUnit(db, "u-4", "IN_REVIEW", 1);
      await db.query("UPDATE swarmx_work_units SET review_by = 's-r' WHERE id = ?", ["u-4"]);
      await blockReview(db, { unitId: "u-4", expectedFence: 1, reasonCode: "review_unavailable", reason: "down" });
      const blockedReplay = await blockReview(db, {
        unitId: "u-4", expectedFence: 1, reasonCode: "review_unavailable", reason: "down",
      });
      expect(blockedReplay.state).toBe("REVIEW_BLOCKED");
      const blockEvents = await db.query<{ code: string }>("SELECT code FROM swarmx_events WHERE unit_id = ?", ["u-4"]);
      expect(blockEvents.rows.map((event) => event.code)).toEqual(["review_unavailable"]);
    });
  });

  test("replaying beginReview and finalize heals a missing event", async () => {
    await withDb(async (db) => {
      await seedUnit(db, "u-5", "SUBMITTED", 1);
      await beginReviewWorkUnit(db, { unitId: "u-5", unitFence: 1, reviewBy: "s-r" });
      await db.query("DELETE FROM swarmx_events WHERE unit_id = ?", ["u-5"]);
      const inReview = await beginReviewWorkUnit(db, { unitId: "u-5", unitFence: 1, reviewBy: "s-r" });
      expect(inReview.state).toBe("IN_REVIEW");
      let events = await db.query<{ code: string }>("SELECT code FROM swarmx_events WHERE unit_id = ?", ["u-5"]);
      expect(events.rows.map((event) => event.code)).toEqual(["review_started"]);

      await seedUnit(db, "u-6", "PUBLISHING", 1);
      await seedEffect(db, "u-6", 1, "backend_complete");
      await finalizeAfterEffect(db, { unitId: "u-6", unitFence: 1 }, "PUBLISHING", "DONE", "backend_complete");
      await db.query("DELETE FROM swarmx_events WHERE unit_id = ?", ["u-6"]);
      const done = await finalizeAfterEffect(
        db, { unitId: "u-6", unitFence: 1 }, "PUBLISHING", "DONE", "backend_complete",
      );
      expect(done.state).toBe("DONE");
      events = await db.query<{ code: string }>("SELECT code FROM swarmx_events WHERE unit_id = ?", ["u-6"]);
      expect(events.rows.map((event) => event.code)).toEqual(["publish_finalized"]);
    });
  });
});
