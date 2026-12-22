import { describe, expect, test } from "bun:test";
import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";
import { executePresetQuery, readSwarmxLedgerFromDb } from "./query-tools";

const T0 = Date.parse("2026-12-21T10:00:00.000Z");

async function seed(db: DatabaseAdapter): Promise<void> {
  await db.exec(`CREATE TABLE swarmx_work_units (
    id TEXT PRIMARY KEY, mission_pk TEXT NOT NULL, call_id TEXT NOT NULL, cell_id TEXT,
    attempt_no INTEGER NOT NULL, state TEXT NOT NULL, fence INTEGER NOT NULL DEFAULT 0
  )`);
  await db.exec(`CREATE TABLE swarmx_events (
    event_id TEXT PRIMARY KEY, mission_pk TEXT NOT NULL, unit_id TEXT, cell_id TEXT,
    type TEXT NOT NULL, code TEXT, actor TEXT, payload_json TEXT, at INTEGER NOT NULL,
    correlation_id TEXT
  )`);
  await db.query(
    `INSERT INTO swarmx_work_units (id, mission_pk, call_id, cell_id, attempt_no, state, fence)
     VALUES ('u1', 'm1', 'call-1', 'cell-1', 2, 'DONE', 4)`,
  );
  const rows: Array<[string, string, number]> = [
    ["wu:u1:1", "worker_bound", T0],
    ["wu:u1:2", "review_started", T0 + 1000],
    ["wu:u1:3", "review_approved", T0 + 2000],
    ["wu:u1:4", "unit_cancelled", T0 + 3000],
  ];
  for (const [eventId, code, at] of rows) {
    await db.query(
      `INSERT INTO swarmx_events
         (event_id, mission_pk, unit_id, cell_id, type, code, actor, payload_json, at, correlation_id)
       VALUES (?, 'm1', 'u1', 'cell-1', 'work_unit_transition', ?, 'coordinator', ?, ?, 'call-1')`,
      [eventId, code, JSON.stringify({ from: "X", to: "Y", fence: Number(eventId.split(":")[2]) }), at],
    );
  }
}

describe("P6 swarmx_events presets", () => {
  test("the ledger preset exposes mission, attempt and dispatch token per event", async () => {
    const db = await createLibSQLAdapter({ url: ":memory:" });
    try {
      await seed(db);
      const result = await executePresetQuery(db, "swarmx_ledger");
      expect(result.rowCount).toBe(4);
      expect(result.columns).toEqual(
        expect.arrayContaining(["mission_pk", "unit_id", "attempt_no", "correlation_id", "code"]),
      );
      expect(result.rows[0]).toMatchObject({
        mission_pk: "m1",
        unit_id: "u1",
        attempt_no: 2,
        correlation_id: "call-1",
        code: "worker_bound",
      });
    } finally {
      await db.close?.();
    }
  });

  test("the metrics preset derives attempts, cancellations and review latency", async () => {
    const db = await createLibSQLAdapter({ url: ":memory:" });
    try {
      await seed(db);
      const result = await executePresetQuery(db, "swarmx_metrics");
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({
        mission_pk: "m1",
        units: 1,
        events: 4,
        cancellations: 1,
        orphan_reaps: 0,
        avg_review_latency_ms: 1000,
      });
    } finally {
      await db.close?.();
    }
  });
});

describe("P6 swarmx ledger replay", () => {
  test("replay correlates by mission, attempt and dispatch token", async () => {
    const db = await createLibSQLAdapter({ url: ":memory:" });
    try {
      await seed(db);
      const events = await readSwarmxLedgerFromDb(db, { mission: "m1", attempt: 2, correlation: "call-1" });
      expect(events).toHaveLength(4);
      expect(events.map((event) => event.delta_ms)).toEqual([0, 1000, 1000, 1000]);
      expect(events.map((event) => event.decision_type)).toEqual([
        "worker_bound",
        "review_started",
        "review_approved",
        "unit_cancelled",
      ]);
      expect(events[0]).toMatchObject({
        epic_id: "cell-1",
        event_type: "DECISION",
        payload: { ledger: { mission_pk: "m1", unit_id: "u1", attempt_no: 2, correlation_id: "call-1" } },
      });
    } finally {
      await db.close?.();
    }
  });

  test("an unknown correlation dimension returns nothing", async () => {
    const db = await createLibSQLAdapter({ url: ":memory:" });
    try {
      await seed(db);
      expect(await readSwarmxLedgerFromDb(db, { correlation: "nope" })).toEqual([]);
    } finally {
      await db.close?.();
    }
  });
});
