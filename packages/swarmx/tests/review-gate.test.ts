/**
 * P3 bounded review gate: REVIEW_BLOCKED is reversible, a review deadline
 * times out as REVIEW_TIMEOUT, and waivers are traced rows that never approve.
 */
import { describe, expect, test } from "bun:test";
import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";
import { formatReviewUnavailableMessage } from "../src/tools/review/effects.js";
import { ensureWorkUnitSchema } from "../src/workunit/schema.js";
import { reviewEffectPlan } from "../src/workunit/commands/review-plan.js";
import {
  activeWaivers,
  blockReview,
  DEFAULT_REVIEW_DEADLINE_MS,
  expireReview,
  getWorkUnit,
  recordWaiver,
  resumeReview,
  revokeWaiver,
} from "../src/workunit/store.js";

async function withDb(run: (db: DatabaseAdapter) => Promise<void>): Promise<void> {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  try {
    await ensureWorkUnitSchema(db);
    await run(db);
  } finally {
    await db.close?.();
  }
}

async function seedReviewUnit(db: DatabaseAdapter, id: string, deadline: number | null): Promise<void> {
  await db.query(
    `INSERT INTO swarmx_missions (id, project, session_id, mission_id, state, fence, created_at, updated_at)
     VALUES ('m-${id}', 'p', 's-${id}', 'mission-${id}', 'OPEN', 1, 0, 0)`,
  );
  await db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, review_by, review_deadline_at, created_at, updated_at)
     VALUES ('${id}', 'p', 'm-${id}', 'call-${id}', 'cell-${id}', 'idem-${id}', 1, 'IN_REVIEW', 1, 's-${id}', ${deadline === null ? "NULL" : deadline}, 0, 0)`,
  );
}

describe("review unavailable message", () => {
  const cases = [
    {
      name: "waiver and block both persisted",
      input: { message: "backend KO", waiverId: "w-1", blockError: null },
      expected: "review_unavailable: the review backend is unavailable (backend KO); waiver w-1 recorded; the unit is REVIEW_BLOCKED",
    },
    {
      name: "no waiver and the block failed",
      input: { message: "backend KO", waiverId: null, blockError: "fence mismatch" },
      expected: "review_unavailable: the review backend is unavailable (backend KO); no waiver could be recorded; the unit could NOT be marked REVIEW_BLOCKED (fence mismatch) and remains IN_REVIEW - run reconcile",
    },
    {
      name: "waiver recorded but the block failed",
      input: { message: "timeout", waiverId: "w-2", blockError: "unit left IN_REVIEW" },
      expected: "review_unavailable: the review backend is unavailable (timeout); waiver w-2 recorded; the unit could NOT be marked REVIEW_BLOCKED (unit left IN_REVIEW) and remains IN_REVIEW - run reconcile",
    },
  ];
  for (const { name, input, expected } of cases) {
    test(name, () => {
      const message = formatReviewUnavailableMessage(input);
      expect(message).toBe(expected);
      // The message must never claim a block that did not happen.
      if (input.blockError !== null) {
        expect(message).not.toContain("the unit is REVIEW_BLOCKED");
        expect(message).toContain("IN_REVIEW");
        expect(message).toContain("reconcile");
      }
    });
  }
});

describe("review receipt satisfiability", () => {
  test("an approval with a complete receipt is satisfiable without CLI output", () => {
    const unit = {
      id: "u-receipt",
      fence: 4,
      state: "IN_REVIEW",
      review_by: "s-receipt",
      worker_agent: "swarm/swarm-worker",
      cell_id: "cell-receipt",
      evidence_json: JSON.stringify({ summary: "done", filesTouched: ["src/a.ts"] }),
      completion_amendment_json: null,
      review_diff_hash: null,
    };
    const input = {
      unitId: "u-receipt",
      status: "approved" as const,
      summary: "done",
      projectPath: "/tmp/project",
      receipt: { verification: { passed: true }, files_touched: ["src/a.ts"] },
    };
    expect(reviewEffectPlan(unit as never, input).decision.kind).toBe("approve");
  });
});

describe("bounded review gate", () => {
  test("a scope failure blocks the review and resume is the only reversal", async () => {
    await withDb(async (db) => {
      await seedReviewUnit(db, "u1", Date.now() + DEFAULT_REVIEW_DEADLINE_MS);
      const blocked = await blockReview(db, {
        unitId: "u1",
        expectedFence: 1,
        reasonCode: "review_blocked",
        reason: "files_touched differs from the worker evidence",
      });
      expect(blocked.state).toBe("REVIEW_BLOCKED");
      expect(blocked.reason_code).toBe("review_blocked");
      expect(blocked.reason).toContain("files_touched");

      // Replay of the same block is idempotent.
      const replay = await blockReview(db, {
        unitId: "u1",
        expectedFence: 1,
        reasonCode: "review_blocked",
        reason: "files_touched differs from the worker evidence",
      });
      expect(replay.fence).toBe(blocked.fence);

      const resumed = await resumeReview(db, { unitId: "u1", expectedFence: blocked.fence });
      expect(resumed.state).toBe("IN_REVIEW");
      expect(resumed.reason).toBeNull();
      expect(resumed.review_deadline_at).toBeGreaterThan(Date.now());
    });
  });

  test("an elapsed review deadline blocks as REVIEW_TIMEOUT", async () => {
    await withDb(async (db) => {
      await seedReviewUnit(db, "u2", 1_000);
      expect(await expireReview(db, { unitId: "u2", now: 999 })).toBeNull();
      const timedOut = await expireReview(db, { unitId: "u2", now: 1_001 });
      expect(timedOut?.state).toBe("REVIEW_BLOCKED");
      expect(timedOut?.reason_code).toBe("review_timeout");
      expect(timedOut?.review_deadline_at).toBeNull();
    });
  });

  test("waivers are traced rows, revocable, and never touch the unit state", async () => {
    await withDb(async (db) => {
      await seedReviewUnit(db, "u3", null);
      await blockReview(db, { unitId: "u3", expectedFence: 1, reasonCode: "review_unavailable", reason: "backend KO" });
      const waiver = await recordWaiver(db, {
        missionPk: "m-u3",
        unitId: "u3",
        cellId: "cell-u3",
        kind: "review_unavailable",
        reason: "review backend KO",
        actor: "s-u3",
      });
      const active = await activeWaivers(db, { missionPk: "m-u3", unitId: "u3", kind: "review_unavailable" });
      expect(active.map((row) => row.waiver_id)).toEqual([waiver.waiver_id]);
      // A waiver documents an outage; it never approves or unblocks by itself.
      expect((await getWorkUnit(db, "u3"))?.state).toBe("REVIEW_BLOCKED");

      await revokeWaiver(db, waiver.waiver_id);
      expect(await activeWaivers(db, { missionPk: "m-u3", unitId: "u3" })).toEqual([]);
    });
  });

  test("a waiver without a reason is refused", async () => {
    await withDb(async (db) => {
      await seedReviewUnit(db, "u4", null);
      await expect(
        recordWaiver(db, { missionPk: "m-u4", kind: "review_unavailable", reason: "   " }),
      ).rejects.toThrow("non-blank reason");
    });
  });

  test("a pre-P3 database migrates the work unit state CHECK in place", async () => {
    const db = await createLibSQLAdapter({ url: ":memory:" });
    try {
      // Old shape: the state CHECK predates REVIEW_BLOCKED.
      await db.exec(`CREATE TABLE swarmx_work_units (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, mission_pk TEXT NOT NULL, call_id TEXT NOT NULL,
        cell_id TEXT, idem_key TEXT NOT NULL, attempt_no INTEGER NOT NULL, retry_of TEXT,
        state TEXT NOT NULL CHECK (state IN ('RESERVED', 'BOUND', 'SUBMITTED', 'IN_REVIEW', 'APPROVED', 'PUBLISHING', 'RETURNING', 'DONE', 'CHANGES_REQUESTED', 'REJECTED', 'CANCELLED', 'ABANDONED', 'REVOKED', 'FAILED')),
        fence INTEGER NOT NULL DEFAULT 0, dispatch_token TEXT, worker_session TEXT, worker_agent TEXT,
        budget_charge REAL, evidence_hash TEXT, diff_hash TEXT, evidence_json TEXT, review_verdict TEXT,
        review_by TEXT, review_feedback_json TEXT, verification_receipt_json TEXT,
        completion_amendment_json TEXT, review_diff_hash TEXT, reason TEXT, error_json TEXT,
        legacy_source TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE (project, call_id), UNIQUE (project, idem_key)
      )`);
      const insert = (id: string, state: string) =>
        db.query(
          `INSERT INTO swarmx_work_units (id, project, mission_pk, call_id, idem_key, attempt_no, state, created_at, updated_at)
           VALUES (?, 'p', 'm', ?, ?, 1, ?, 0, 0)`,
          [id, `call-${id}`, `idem-${id}`, state],
        );
      await insert("old", "IN_REVIEW");
      await expect(insert("blocked-before", "REVIEW_BLOCKED")).rejects.toThrow();

      await ensureWorkUnitSchema(db);

      // The existing row survived and the widened CHECK accepts the new state.
      const kept = await getWorkUnit(db, "old");
      expect(kept?.state).toBe("IN_REVIEW");
      await insert("blocked-after", "REVIEW_BLOCKED");
      expect((await getWorkUnit(db, "blocked-after"))?.state).toBe("REVIEW_BLOCKED");
    } finally {
      await db.close?.();
    }
  });
});
