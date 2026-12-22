import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";
import {
  checkLedgerCompleteness,
  createDatabaseSessionEventAppend,
  createLedgerSessionEventSink,
  emitDecision,
  projectLedgerRowToSessionEvent,
  projectLedgerToSessionJsonl,
  sessionEventToLedgerEntry,
  type SessionEvent,
  type SessionEventLedgerRow,
} from "../src/session-events.js";
import { ensureWorkUnitSchema } from "../src/workunit/schema.js";
import { transitionWorkUnit } from "../src/workunit/store/transitions.js";

const DECISION: SessionEvent = {
  session_id: "ses-1",
  epic_id: "epic-1",
  timestamp: "2026-12-21T10:00:00.000Z",
  event_type: "DECISION",
  decision_type: "dispatch_refused",
  code: "review_unavailable",
  correlation_id: "call-1",
  payload: { reason: "backend down" },
};

function ledgerRow(overrides: Partial<SessionEventLedgerRow> = {}): SessionEventLedgerRow {
  const entry = sessionEventToLedgerEntry(DECISION);
  return {
    event_id: "evt-1",
    mission_pk: "m-1",
    unit_id: null,
    cell_id: "cell-1",
    type: entry.type,
    code: entry.code ?? null,
    actor: entry.actor ?? null,
    payload_json: entry.payloadJson,
    at: entry.at,
    correlation_id: entry.correlationId ?? null,
    ...overrides,
  };
}

async function withDb(run: (db: DatabaseAdapter) => Promise<void>): Promise<void> {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  try {
    await ensureWorkUnitSchema(db);
    await run(db);
  } finally {
    await db.close?.();
  }
}

async function seedUnit(db: DatabaseAdapter, id: string, fence: number): Promise<void> {
  await db.query(
    `INSERT INTO swarmx_missions (id, project, session_id, mission_id, state, fence, created_at, updated_at)
     VALUES ('m-${id}', 'p', 's', 'mission', 'OPEN', 1, 0, 0)`,
  );
  await db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, created_at, updated_at)
     VALUES ('${id}', 'p', 'm-${id}', 'call-${id}', 'cell-${id}', 'idem', 1, 'RESERVED', ${fence}, 0, 0)`,
  );
}

describe("P6 ledger projection: the JSONL record is derived from swarmx_events", () => {
  test("a session event is stored with its closed code and correlation id", () => {
    const entry = sessionEventToLedgerEntry(DECISION);
    expect(entry.type).toBe("session_decision");
    expect(entry.code).toBe("review_unavailable");
    expect(entry.correlationId).toBe("call-1");
    expect(entry.at).toBe(Date.parse(DECISION.timestamp));
    expect(JSON.parse(entry.payloadJson)).toEqual(DECISION);
  });

  test("a violation is stored under its own event family", () => {
    const entry = sessionEventToLedgerEntry({
      session_id: "ses-1",
      epic_id: "",
      timestamp: "2026-12-21T10:00:00.000Z",
      event_type: "VIOLATION",
      violation_type: "skip_bypass_attempt",
      payload: {},
    });
    expect(entry.type).toBe("session_violation");
  });

  test("the projection keeps the exact JSONL line shape", () => {
    const projected = projectLedgerRowToSessionEvent(ledgerRow());
    expect(projected).toEqual(DECISION);
    expect(Object.keys(projected)).toEqual(Object.keys(DECISION));
  });

  test("the projection reads code and correlation id from the ledger columns", () => {
    const projected = projectLedgerRowToSessionEvent(
      ledgerRow({ code: "review_timeout", correlation_id: "call-2" }),
    );
    expect(projected.code).toBe("review_timeout");
    expect(projected.correlation_id).toBe("call-2");
  });

  test("the sink writes what the ledger returned, not the caller event", () => {
    const written: SessionEvent[] = [];
    const sink = createLedgerSessionEventSink(
      () => ledgerRow({ code: "review_approved", payload_json: JSON.stringify({ ...DECISION, payload: { enriched: true } }) }),
      (event) => written.push(event),
    );
    sink(DECISION);
    expect(written).toHaveLength(1);
    expect(written[0]?.code).toBe("review_approved");
    expect(written[0]?.payload).toEqual({ enriched: true });
  });

  test("two distinct ledger events with the same JSONL projection are both written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "swarmx-ledger-duplicates-"));
    const output = join(dir, "ses-1.jsonl");
    try {
      await withDb(async (db) => {
        const entry = sessionEventToLedgerEntry(DECISION);
        for (const eventId of ["evt-duplicate-1", "evt-duplicate-2"]) {
          await db.query(
            `INSERT INTO swarmx_events
               (event_id, mission_pk, unit_id, cell_id, type, code, actor, payload_json, at, correlation_id)
             VALUES (?, 'm-1', NULL, 'cell-1', ?, ?, ?, ?, ?, ?)`,
            [eventId, entry.type, entry.code ?? null, entry.actor ?? null, entry.payloadJson, entry.at, entry.correlationId ?? null],
          );
        }

        const first = await projectLedgerToSessionJsonl(db, { sessionId: "ses-1", outputPath: output });
        expect(first).toMatchObject({ rows: 2, written: 2 });

        const second = await projectLedgerToSessionJsonl(db, { sessionId: "ses-1", outputPath: output });
        expect(second.written).toBe(0);

        const lines = readFileSync(output, "utf-8").trim().split("\n");
        expect(lines).toHaveLength(2);
        expect(lines[0]).toBe(lines[1]);
        expect(JSON.parse(lines[0] as string)).toEqual(DECISION);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("projectLedgerToSessionJsonl derives the file from the ledger and is idempotent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "swarmx-ledger-"));
    const output = join(dir, "ses-1.jsonl");
    try {
      await withDb(async (db) => {
        const entry = sessionEventToLedgerEntry(DECISION);
        await db.query(
          `INSERT INTO swarmx_events
             (event_id, mission_pk, unit_id, cell_id, type, code, actor, payload_json, at, correlation_id)
           VALUES ('evt-1', 'm-1', NULL, 'cell-1', ?, ?, ?, ?, ?, ?)`,
          [entry.type, entry.code ?? null, entry.actor ?? null, entry.payloadJson, entry.at, entry.correlationId ?? null],
        );

        const first = await projectLedgerToSessionJsonl(db, { sessionId: "ses-1", outputPath: output });
        expect(first).toMatchObject({ rows: 1, written: 1 });

        const second = await projectLedgerToSessionJsonl(db, { sessionId: "ses-1", outputPath: output });
        expect(second.written).toBe(0);

        const lines = readFileSync(output, "utf-8").trim().split("\n");
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0] as string)).toEqual(DECISION);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P6 runtime sink: the ledger is written first, the JSONL is its projection", () => {
  test("a runtime decision lands in swarmx_events and the JSONL line is the persisted row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "swarmx-runtime-"));
    const output = join(dir, "ses-1.jsonl");
    try {
      await withDb(async (db) => {
        const sink = createLedgerSessionEventSink(
          createDatabaseSessionEventAppend(db, { newEventId: () => "session:evt-1" }),
          (event) => appendFileSync(output, `${JSON.stringify(event)}\n`, "utf-8"),
        );

        // Same call the runtime makes: emitDecision over the injected sink.
        emitDecision(sink, {
          sessionID: "ses-1",
          epicID: "epic-1",
          decisionType: "dispatch_refused",
          code: "review_unavailable",
          correlationId: "call-1",
          payload: { reason: "backend down" },
        });
        expect(sink.pending()).toBe(1);
        await sink.drain();
        expect(sink.pending()).toBe(0);

        const stored = await db.query<SessionEventLedgerRow>(
          `SELECT event_id, mission_pk, unit_id, cell_id, type, code, actor, payload_json, at, correlation_id
             FROM swarmx_events WHERE event_id = 'session:evt-1'`,
        );
        expect(stored.rows).toHaveLength(1);
        const row = stored.rows[0] as SessionEventLedgerRow;
        expect(row.type).toBe("session_decision");
        expect(row.code).toBe("review_unavailable");
        expect(row.correlation_id).toBe("call-1");
        expect(row.mission_pk).toBe("epic-1");

        const lines = readFileSync(output, "utf-8").trim().split("\n");
        expect(lines).toHaveLength(1);
        const line = JSON.parse(lines[0] as string) as SessionEvent;
        expect(line).toEqual(projectLedgerRowToSessionEvent(row));
        expect(Object.keys(line)).toEqual([
          "session_id",
          "epic_id",
          "timestamp",
          "event_type",
          "decision_type",
          "code",
          "correlation_id",
          "payload",
        ]);
        expect(line.session_id).toBe("ses-1");
        expect(line.payload).toEqual({ reason: "backend down" });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("queued appends settle in emission order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "swarmx-runtime-order-"));
    const output = join(dir, "ses-1.jsonl");
    try {
      await withDb(async (db) => {
        let sequence = 0;
        const sink = createLedgerSessionEventSink(
          createDatabaseSessionEventAppend(db, { newEventId: () => `session:evt-${++sequence}` }),
          (event) => appendFileSync(output, `${JSON.stringify(event)}\n`, "utf-8"),
        );
        emitDecision(sink, { sessionID: "ses-1", decisionType: "mission_drafted" });
        emitDecision(sink, { sessionID: "ses-1", decisionType: "mission_confirmed" });
        expect(sink.pending()).toBe(2);
        await sink.drain();

        const lines = readFileSync(output, "utf-8").trim().split("\n");
        expect(lines.map((line) => (JSON.parse(line) as SessionEvent).decision_type)).toEqual([
          "mission_drafted",
          "mission_confirmed",
        ]);
        const rows = await db.query<{ payload_json: string }>(
          "SELECT payload_json FROM swarmx_events ORDER BY event_id",
        );
        expect(rows.rows.map((row) => (JSON.parse(row.payload_json) as SessionEvent).decision_type)).toEqual([
          "mission_drafted",
          "mission_confirmed",
        ]);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the async sink writes the persisted row, never the caller event", async () => {
    const written: SessionEvent[] = [];
    const sink = createLedgerSessionEventSink(
      async () =>
        ledgerRow({
          code: "review_approved",
          payload_json: JSON.stringify({ ...DECISION, payload: { enriched: true } }),
        }),
      (event) => written.push(event),
    );
    sink(DECISION);
    await sink.drain();
    expect(written).toHaveLength(1);
    expect(written[0]?.code).toBe("review_approved");
    expect(written[0]?.payload).toEqual({ enriched: true });
  });
});

describe("P6 completeness invariant: each unit transition has exactly one event", () => {
  test("a full lifecycle is complete and a removed event is detected", async () => {
    await withDb(async (db) => {
      await seedUnit(db, "u1", 0);
      const steps = [
        { from: "RESERVED", to: "BOUND", patch: { kind: "bind", workerSession: "s", workerAgent: "a" } },
        { from: "BOUND", to: "SUBMITTED", patch: { kind: "submit", evidenceHash: "e", diffHash: "d", evidenceJson: "{}" } },
        { from: "SUBMITTED", to: "IN_REVIEW", patch: { kind: "begin_review", reviewBy: "r" } },
        { from: "IN_REVIEW", to: "APPROVED", patch: { kind: "approve", reviewVerdict: "approved" } },
        { from: "APPROVED", to: "PUBLISHING", patch: { kind: "start_publish" } },
        { from: "PUBLISHING", to: "DONE", patch: { kind: "finalize" } },
      ] as const;
      for (const [index, step] of steps.entries()) {
        await transitionWorkUnit(db, {
          unitId: "u1",
          expectedState: step.from,
          unitFence: index,
          nextState: step.to,
          patch: step.patch,
        });
      }

      const complete = await checkLedgerCompleteness(db, "m-u1");
      expect(complete.complete).toBe(true);
      expect(complete.units).toEqual([
        { unitId: "u1", fence: 6, events: 6, firstEventFence: 1, complete: true },
      ]);

      await db.query("DELETE FROM swarmx_events WHERE event_id = 'wu:u1:3'");
      const broken = await checkLedgerCompleteness(db, "m-u1");
      expect(broken.complete).toBe(false);
      expect(broken.units[0]).toMatchObject({ unitId: "u1", fence: 6, events: 5, complete: false });
    });
  });

  test("a unit with transitions but no ledger events is incomplete", async () => {
    await withDb(async (db) => {
      await seedUnit(db, "u1", 2);
      const result = await checkLedgerCompleteness(db, "m-u1");
      expect(result.complete).toBe(false);
      expect(result.units[0]).toMatchObject({ unitId: "u1", fence: 2, events: 0, firstEventFence: null });
    });
  });
});
