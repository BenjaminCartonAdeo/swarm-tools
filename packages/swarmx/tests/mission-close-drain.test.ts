import { afterEach, describe, expect, test } from "bun:test";
import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";
import { ensureWorkUnitSchema, type Mission, type WorkUnitState } from "../src/workunit/schema.js";
import { createMission } from "../src/workunit/mission.js";
import {
  beginMissionClose,
  finishMissionClose,
  MissionNotDrainedError,
} from "../src/workunit/store.js";
import { DEFAULT_CLOSE_GRACE_MS } from "../src/workunit/store/mission.js";
import { listMissionCellProjection } from "../src/workunit/projection/cells.js";

const policy = {
  total: 12,
  perCellIterations: 3,
  workerShare: { agent: "swarm-worker", maxFraction: 0.25 },
  version: 1 as const,
};

describe("mission close drain and cell projection barrier", () => {
  let db: DatabaseAdapter | undefined;

  afterEach(async () => {
    await db?.close?.();
    db = undefined;
  });

  async function missionWithCells(cells: readonly string[]): Promise<{ db: DatabaseAdapter; mission: Mission }> {
    const adapter = await createLibSQLAdapter({ url: ":memory:" });
    db = adapter;
    await ensureWorkUnitSchema(adapter);
    const mission = await createMission(adapter, {
      project: "close-project",
      sessionId: "close-session",
      missionId: "close-mission",
      allowNonCanonicalId: true,
      mode: "dev",
      budgetPolicy: policy,
    });
    for (const cell of cells) {
      await adapter.query(
        `INSERT INTO swarmx_cell_specs (cell_id, mission_pk, spec_key, spec_json, rendered_prompt, created_at)
         VALUES (?, ?, 'spec', '{}', 'prompt', ?)`,
        [cell, mission.id, Date.now()],
      );
    }
    return { db: adapter, mission };
  }

  async function seedUnit(
    adapter: DatabaseAdapter,
    mission: Mission,
    input: { id: string; cellId: string | null; state: WorkUnitState },
  ): Promise<void> {
    const now = Date.now();
    await adapter.query(
      `INSERT INTO swarmx_work_units
         (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, created_at, updated_at)
       VALUES (?, 'close-project', ?, ?, ?, ?, 1, ?, 0, ?, ?)`,
      [input.id, mission.id, `call-${input.id}`, input.cellId, `idem-${input.id}`, input.state, now, now],
    );
  }

  async function close(mission: Mission, intent: "finish" | "cancel", now?: number) {
    const closing = await beginMissionClose(db!, {
      missionPk: mission.id,
      expectedFence: Number(mission.fence),
      ownerSessionId: mission.session_id,
      intent,
    });
    return finishMissionClose(db!, {
      missionPk: mission.id,
      expectedFence: Number(closing.fence),
      ownerSessionId: mission.session_id,
      ...(now === undefined ? {} : { now }),
    });
  }

  test("T2: finishing with an open cell closes CLOSED_INCOMPLETE and cancels the projection", async () => {
    const { db: adapter, mission } = await missionWithCells(["cell-a"]);
    const finished = await close(mission, "finish");
    expect(finished.state).toBe("CLOSED_INCOMPLETE");
    expect(finished.outcome).toBe("incomplete");
    const projection = await listMissionCellProjection(adapter, mission.id);
    expect(projection).toEqual([
      expect.objectContaining({ cell_id: "cell-a", state: "cancelled", reason_code: "mission_closed" }),
    ]);
  });

  test("a fully done projection finishes as delivered", async () => {
    const { db: adapter, mission } = await missionWithCells(["cell-a"]);
    await seedUnit(adapter, mission, { id: "unit-a", cellId: "cell-a", state: "DONE" });
    const finished = await close(mission, "finish");
    expect(finished.state).toBe("FINISHED");
    expect(finished.outcome).toBe("delivered");
    const projection = await listMissionCellProjection(adapter, mission.id);
    expect(projection).toEqual([expect.objectContaining({ cell_id: "cell-a", state: "done" })]);
  });

  test("a mission without cells still finishes delivered (legacy missions)", async () => {
    const { mission } = await missionWithCells([]);
    const finished = await close(mission, "finish");
    expect(finished.state).toBe("FINISHED");
    expect(finished.outcome).toBe("delivered");
  });

  test("T3: a BOUND unit inside the grace window requests cancel and keeps the mission CLOSING", async () => {
    const { db: adapter, mission } = await missionWithCells(["cell-a"]);
    await seedUnit(adapter, mission, { id: "unit-bound", cellId: "cell-a", state: "BOUND" });
    const closing = await beginMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(mission.fence),
      ownerSessionId: mission.session_id,
      intent: "finish",
    });
    await expect(finishMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(closing.fence),
      ownerSessionId: mission.session_id,
      now: Number(closing.updated_at) + 1,
    })).rejects.toBeInstanceOf(MissionNotDrainedError);
    const unit = await adapter.query("SELECT state, reason_code FROM swarmx_work_units WHERE id = 'unit-bound'");
    expect(unit.rows[0]).toEqual(expect.objectContaining({ state: "BOUND", reason_code: "mission_closed" }));
  });

  test("T3: after the grace window a BOUND unit is checkpointed then REVOKED(mission_closed)", async () => {
    const { db: adapter, mission } = await missionWithCells(["cell-a"]);
    await seedUnit(adapter, mission, { id: "unit-bound", cellId: "cell-a", state: "BOUND" });
    const closing = await beginMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(mission.fence),
      ownerSessionId: mission.session_id,
      intent: "finish",
    });
    const finished = await finishMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(closing.fence),
      ownerSessionId: mission.session_id,
      now: Number(closing.updated_at) + DEFAULT_CLOSE_GRACE_MS + 1,
    });
    expect(finished.state).toBe("CLOSED_INCOMPLETE");
    const unit = await adapter.query("SELECT state, reason_code FROM swarmx_work_units WHERE id = 'unit-bound'");
    expect(unit.rows[0]).toEqual(expect.objectContaining({ state: "REVOKED", reason_code: "mission_closed" }));
    const checkpoint = await adapter.query("SELECT COUNT(checkpoint_id) AS n FROM swarmx_checkpoints WHERE unit_id = 'unit-bound'");
    expect(Number((checkpoint.rows[0] as Record<string, unknown>).n)).toBe(1);
  });

  test("RESERVED never dispatched is cancelled with never_dispatched", async () => {
    const { db: adapter, mission } = await missionWithCells(["cell-a"]);
    await seedUnit(adapter, mission, { id: "unit-reserved", cellId: "cell-a", state: "RESERVED" });
    const finished = await close(mission, "finish");
    expect(finished.state).toBe("CLOSED_INCOMPLETE");
    const unit = await adapter.query("SELECT state, reason_code FROM swarmx_work_units WHERE id = 'unit-reserved'");
    expect(unit.rows[0]).toEqual(expect.objectContaining({ state: "CANCELLED", reason_code: "never_dispatched" }));
  });

  test("SUBMITTED is never silently cancelled after the grace window", async () => {
    const { db: adapter, mission } = await missionWithCells(["cell-a"]);
    await seedUnit(adapter, mission, { id: "unit-submitted", cellId: "cell-a", state: "SUBMITTED" });
    const closing = await beginMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(mission.fence),
      ownerSessionId: mission.session_id,
      intent: "finish",
    });
    await expect(finishMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(closing.fence),
      ownerSessionId: mission.session_id,
      now: Number(closing.updated_at) + DEFAULT_CLOSE_GRACE_MS + 1,
    })).rejects.toBeInstanceOf(MissionNotDrainedError);
    const unit = await adapter.query("SELECT state, reason_code FROM swarmx_work_units WHERE id = 'unit-submitted'");
    expect(unit.rows[0]).toEqual(expect.objectContaining({ state: "SUBMITTED", reason_code: "review_timeout" }));
  });

  test("T2: an APPROVED unit is promoted to PUBLISHING then failed as effect_timeout after grace", async () => {
    const { db: adapter, mission } = await missionWithCells(["cell-a"]);
    await seedUnit(adapter, mission, { id: "unit-approved", cellId: "cell-a", state: "APPROVED" });
    const closing = await beginMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(mission.fence),
      ownerSessionId: mission.session_id,
      intent: "finish",
    });
    const finished = await finishMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(closing.fence),
      ownerSessionId: mission.session_id,
      now: Number(closing.updated_at) + DEFAULT_CLOSE_GRACE_MS + 1,
    });
    expect(finished.state).toBe("CLOSED_INCOMPLETE");
    const unit = await adapter.query("SELECT state, reason_code FROM swarmx_work_units WHERE id = 'unit-approved'");
    expect(unit.rows[0]).toEqual(expect.objectContaining({ state: "FAILED", reason_code: "effect_timeout" }));
  });

  test("T2: inside the grace window an APPROVED unit is promoted and keeps the mission CLOSING", async () => {
    const { db: adapter, mission } = await missionWithCells(["cell-a"]);
    await seedUnit(adapter, mission, { id: "unit-approved", cellId: "cell-a", state: "APPROVED" });
    const closing = await beginMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(mission.fence),
      ownerSessionId: mission.session_id,
      intent: "finish",
    });
    await expect(finishMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(closing.fence),
      ownerSessionId: mission.session_id,
      now: Number(closing.updated_at) + 1,
    })).rejects.toBeInstanceOf(MissionNotDrainedError);
    const unit = await adapter.query("SELECT state FROM swarmx_work_units WHERE id = 'unit-approved'");
    expect(unit.rows[0]).toEqual(expect.objectContaining({ state: "PUBLISHING" }));
  });

  test("an explicit cancel closes CANCELLED with outcome cancelled", async () => {
    const { db: adapter, mission } = await missionWithCells(["cell-a"]);
    const finished = await close(mission, "cancel");
    expect(finished.state).toBe("CANCELLED");
    expect(finished.outcome).toBe("cancelled");
    const projection = await listMissionCellProjection(adapter, mission.id);
    expect(projection).toEqual([expect.objectContaining({ cell_id: "cell-a", state: "cancelled" })]);
  });

  test("an abandon close intent ends ABANDONED with the abandoned outcome", async () => {
    const { db: adapter, mission } = await missionWithCells(["cell-a"]);
    const closing = await beginMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(mission.fence),
      ownerSessionId: mission.session_id,
      intent: "abandon",
    });
    const finished = await finishMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(closing.fence),
      ownerSessionId: mission.session_id,
    });
    expect(finished.state).toBe("ABANDONED");
    expect(finished.outcome).toBe("abandoned");
  });

  test("abandon + reconcile releases the project build and cleanup gates", async () => {
    const { db: adapter, mission } = await missionWithCells(["cell-a"]);
    const now = Date.now();
    await adapter.query(
      `INSERT INTO swarmx_locks (name, token, owner_session, fence, acquired_at) VALUES
         ('build:close-project', 'b', 'close-session', 1, ?),
         ('cleanup:close-project', 'c', 'close-session', 2, ?)`,
      [now, now],
    );
    const closing = await beginMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(mission.fence),
      ownerSessionId: mission.session_id,
      intent: "abandon",
    });
    await finishMissionClose(adapter, {
      missionPk: mission.id,
      expectedFence: Number(closing.fence),
      ownerSessionId: mission.session_id,
    });
    const { createMissionCommands } = await import("../src/workunit/commands.js");
    const commands = createMissionCommands(adapter, {
      host: { hostInstanceId: "h", hostname: "box", pid: process.pid },
    });
    await commands.reconcileMission(
      { kind: "coordinator", sessionId: mission.session_id },
      { missionPk: mission.id },
    );
    const locks = await adapter.query("SELECT name FROM swarmx_locks WHERE name LIKE '%close-project'");
    expect(locks.rows).toHaveLength(0);
  });
});
