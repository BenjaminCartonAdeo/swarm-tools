/**
 * Task 9 — `swarm_reconcile` finishes stuck publish/return effects.
 *
 * The SPOM shape: a unit parked in PUBLISHING with an `unknown` backend_complete whose
 * request carries the project key. Reconcile drains it, finalizes, and reports the next
 * action instead of leaving the coordinator to guess.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createMissionCommands, MissionActorError } from "../src/workunit/commands.js";
import { environmentBlockedReport } from "../src/workunit/commands/reconcile.js";
import type { WorkUnit, WorkUnitEffect } from "../src/workunit/schema.js";
import { setupWorkUnitRuntime } from "../src/workunit/ports.js";
import { createMissionStateStore } from "../src/state.js";
import { registerTools } from "../src/catalog.js";
import type { SwarmxRuntime, ToolContextLike } from "../src/types.js";
import { createFakeContext, type FakeAgentInfo } from "./helpers.js";
import {
  closeSeededDatabases,
  fakePorts,
  HOST,
  seedUnit,
  type FakePorts,
} from "./workunit-fixtures.js";

afterEach(async () => {
  await closeSeededDatabases();
});

const PROJECT_PATH = "/work/spom";
const COMPLETE_REQUEST = {
  project_key: PROJECT_PATH,
  bead_id: "cell-1",
  agent_name: "worker",
  summary: "done",
  files_touched: ["a.ts"],
};
const FEEDBACK_REQUEST = {
  project_key: PROJECT_PATH,
  task_id: "cell-1",
  worker_id: "worker",
  status: "needs_changes",
};

function reconcileWith(
  db: Awaited<ReturnType<typeof seedUnit>>,
  ports: FakePorts,
  { sessionId = "session", cellId }: { sessionId?: string; cellId?: string } = {},
) {
  const commands = createMissionCommands(db, { host: HOST, ports: () => ports });
  return commands.reconcile(
    { kind: "coordinator", sessionId },
    { missionPk: "mission-1", ...(cellId === undefined ? {} : { cellId }) },
  );
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not reached before timeout");
}

describe("reconcile stuck publish effects", () => {
  test("completes a unit stuck in PUBLISHING once the backend recovers", async () => {
    const db = await seedUnit([
      { effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_REQUEST, state: "unknown" },
    ]);
    const ports = fakePorts({ cells: [{ status: "closed", completionOperationId: "eff-c" }] });

    const [report] = await reconcileWith(db, ports);

    expect(report?.stateBefore).toBe("PUBLISHING");
    expect(report?.stateAfter).toBe("DONE");
    expect(report?.outcome).toBe("completed");
    expect(report?.unitId).toBe("unit-1");
    expect(report?.cellId).toBe("cell-1");
    expect(report?.effects).toHaveLength(1);
    expect(report?.effects[0]).toMatchObject({ kind: "backend_complete", state: "succeeded" });
    expect(report?.nextActions).toEqual([]);
    // The cell was already closed with the effect's identity: no backend call needed.
    expect(ports.calls).toHaveLength(0);
  });

  test("reports needs_human with the effect error when the failure is definite", async () => {
    const db = await seedUnit([
      { effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_REQUEST, state: "unknown" },
    ]);
    const ports = fakePorts({ cells: [null] });

    const [report] = await reconcileWith(db, ports);

    expect(report?.outcome).toBe("needs_human");
    expect(report?.stateAfter).toBe("PUBLISHING");
    expect(report?.effects[0]).toMatchObject({ kind: "backend_complete", state: "failed_mandatory" });
    const error = JSON.stringify(report?.effects[0]?.error);
    expect(error).toContain(PROJECT_PATH);
    expect(error).toContain("cell-1");
    expect(report?.nextActions.length).toBeGreaterThan(0);
  });

  test("stops at the attempt cap without calling the backend", async () => {
    const db = await seedUnit([
      {
        effectId: "eff-c", kind: "backend_complete", mandatory: true,
        request: COMPLETE_REQUEST, state: "unknown", attempt: 5,
      },
    ]);
    const ports = fakePorts({ cells: [{ status: "open" }] });

    const [report] = await reconcileWith(db, ports);

    expect(report?.outcome).toBe("needs_human");
    expect(report?.stateAfter).toBe("PUBLISHING");
    expect(ports.calls).toHaveLength(0);
    expect(ports.order).toEqual([]);
  });

  test("two concurrent reconciles run the backend once", async () => {
    const db = await seedUnit([
      { effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_REQUEST, state: "unknown" },
    ]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const ports = fakePorts({
      cells: [{ status: "open" }, { status: "closed", completionOperationId: "eff-c" }],
      tool: async () => {
        started += 1;
        await gate;
        return { ok: true };
      },
    });

    const both = Promise.all([reconcileWith(db, ports), reconcileWith(db, ports)]);
    await waitFor(() => started > 0);
    release();
    const [first, second] = await both;

    expect(ports.calls).toHaveLength(1);
    expect(first?.[0]?.stateAfter).toBe("DONE");
    expect(second?.[0]?.stateAfter).toBe("DONE");
    expect(first?.[0]?.outcome).toBe("completed");
    expect(second?.[0]?.outcome).toBe("completed");
  });

  test("a RETURNING unit with an unknown backend_feedback ends CHANGES_REQUESTED", async () => {
    const db = await seedUnit(
      [{ effectId: "eff-f", kind: "backend_feedback", mandatory: true, request: FEEDBACK_REQUEST, state: "unknown" }],
      { unitState: "RETURNING" },
    );
    const ports = fakePorts();

    const [report] = await reconcileWith(db, ports);

    expect(report?.stateBefore).toBe("RETURNING");
    expect(report?.stateAfter).toBe("CHANGES_REQUESTED");
    expect(report?.outcome).toBe("completed");
    expect(ports.calls.map((call) => call.name)).toEqual(["swarm_review_feedback"]);
  });

  test("rejects a non-owner actor", async () => {
    const db = await seedUnit([
      { effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_REQUEST, state: "unknown" },
    ]);
    const ports = fakePorts({ cells: [{ status: "closed", completionOperationId: "eff-c" }] });

    await expect(reconcileWith(db, ports, { sessionId: "intruder" })).rejects.toBeInstanceOf(MissionActorError);
    expect(ports.calls).toHaveLength(0);
  });

  test("FAILED(environment_blocked) is left FAILED and never offered a retry", async () => {
    const db = await seedUnit([], { unitState: "PUBLISHING" });
    await db.query(
      "UPDATE swarmx_work_units SET state = 'FAILED', error_json = ? WHERE id = 'unit-1'",
      [JSON.stringify({ failure_class: "environment_blocked", reason: "artifactory 401" })],
    );
    const ports = fakePorts({ cells: [{ status: "open" }] });

    const reports = await reconcileWith(db, ports);

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ stateBefore: "FAILED", stateAfter: "FAILED", outcome: "needs_human" });
    expect(reports[0]?.nextActions.map((action) => action.tool)).not.toContain("swarm_spawn_retry");
    expect(reports[0]?.nextActions.every((action) => (action.next_action ?? "").length > 0)).toBe(true);
    expect(ports.calls).toHaveLength(0);
  });

  test("a PUBLISHING effect failed environment_blocked is never retried", async () => {
    const db = await seedUnit([
      { effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_REQUEST, state: "unknown" },
    ]);
    await db.query(
      "UPDATE swarmx_effects SET error_json = ? WHERE effect_id = 'eff-c'",
      [JSON.stringify({ failure_class: "environment_blocked", reason: "mcp down" })],
    );
    const ports = fakePorts({ cells: [{ status: "open" }] });

    const [report] = await reconcileWith(db, ports);

    expect(report?.outcome).toBe("needs_human");
    expect(report?.stateAfter).toBe("PUBLISHING");
    expect(ports.calls).toHaveLength(0);
  });

  test("reconcileMission releases a project build gate held by a dead owner session", async () => {
    const db = await seedUnit([], { unitState: "PUBLISHING" });
    await db.query(
      "INSERT INTO swarmx_locks (name, token, owner_session, fence, acquired_at) VALUES ('build:proj', 't', 'ses-dead-owner', 1, 0)",
    );
    const commands = createMissionCommands(db, { host: HOST, ports: () => fakePorts() });

    await commands.reconcileMission(
      { kind: "coordinator", sessionId: "session" },
      { missionPk: "mission-1" },
    );

    const locks = await db.query("SELECT name FROM swarmx_locks WHERE name = 'build:proj'");
    expect(locks.rows).toHaveLength(0);
  });

  test("reconcileMission stamps a review deadline, then times out an elapsed one", async () => {
    const db = await seedUnit([], { unitState: "PUBLISHING" });
    await db.query(
      "UPDATE swarmx_work_units SET state = 'IN_REVIEW', review_deadline_at = NULL WHERE id = 'unit-1'",
    );
    const commands = createMissionCommands(db, { host: HOST, ports: () => fakePorts() });
    const actor = { kind: "coordinator" as const, sessionId: "session" };

    const first = await commands.reconcileMission(actor, { missionPk: "mission-1" });
    expect(first.units).toEqual([]);
    const stamped = await db.query<{ review_deadline_at: number | null }>(
      "SELECT review_deadline_at FROM swarmx_work_units WHERE id = 'unit-1'",
    );
    expect(Number(stamped.rows[0]?.review_deadline_at)).toBeGreaterThan(Date.now());

    await db.query("UPDATE swarmx_work_units SET review_deadline_at = 1 WHERE id = 'unit-1'");
    const second = await commands.reconcileMission(actor, { missionPk: "mission-1" });
    expect(second.units).toHaveLength(1);
    expect(second.units[0]).toMatchObject({
      unitId: "unit-1",
      stateBefore: "IN_REVIEW",
      stateAfter: "REVIEW_BLOCKED",
      outcome: "retry_later",
    });
  });

  test("reconcileMission resumes a REVIEW_BLOCKED unit only in repair mode with an active waiver", async () => {
    const db = await seedUnit([], { unitState: "PUBLISHING" });
    await db.query(
      "UPDATE swarmx_work_units SET state = 'REVIEW_BLOCKED', reason_code = 'review_blocked' WHERE id = 'unit-1'",
    );
    await db.query(
      `INSERT INTO swarmx_waivers (waiver_id, mission_pk, unit_id, cell_id, kind, reason, actor, created_at, revoked_at)
       VALUES ('wv-1', 'mission-1', 'unit-1', 'cell-1', 'review_blocked', 'scope fixed', 'session', 1, NULL)`,
    );
    const commands = createMissionCommands(db, { host: HOST, ports: () => fakePorts() });
    const actor = { kind: "coordinator" as const, sessionId: "session" };

    const reported = await commands.reconcileMission(actor, { missionPk: "mission-1", mode: "report" });
    expect(reported.units).toEqual([]);
    expect((await db.query("SELECT state FROM swarmx_work_units WHERE id = 'unit-1'")).rows[0]).toMatchObject({
      state: "REVIEW_BLOCKED",
    });

    const repaired = await commands.reconcileMission(actor, { missionPk: "mission-1", mode: "repair" });
    expect(repaired.units).toHaveLength(1);
    expect(repaired.units[0]).toMatchObject({
      unitId: "unit-1",
      stateBefore: "REVIEW_BLOCKED",
      stateAfter: "IN_REVIEW",
      outcome: "retry_later",
    });
  });

  test("reconcileMission replays a CLOSING abandon mission to ABANDONED and releases its gates", async () => {
    const db = await seedUnit([], { unitState: "PUBLISHING", missionState: "CLOSING" });
    await db.query("UPDATE swarmx_missions SET close_intent = 'abandon' WHERE id = 'mission-1'");
    await db.query("UPDATE swarmx_work_units SET state = 'DONE' WHERE id = 'unit-1'");
    const commands = createMissionCommands(db, { host: HOST, ports: () => fakePorts() });

    const report = await commands.reconcileMission(
      { kind: "coordinator", sessionId: "session" },
      { missionPk: "mission-1" },
    );

    expect(report.mission).toMatchObject({
      stateBefore: "CLOSING",
      stateAfter: "ABANDONED",
      replayed: true,
      blocked: false,
    });
  });
});

describe("environmentBlockedReport", () => {
  test("builds a needs_human report and never offers a retry", () => {
    const unit = {
      id: "unit-f",
      cell_id: "cell-f",
      state: "FAILED",
      attempt_no: 2,
      fence: 3,
      error_json: JSON.stringify({ failure_class: "environment_blocked", reason: "mcp down" }),
      reason_code: "dispatch_failed",
    } as unknown as WorkUnit;
    const effects = [
      {
        effect_id: "eff-1",
        unit_id: "unit-f",
        kind: "backend_complete",
        mandatory: 1,
        unit_fence: 3,
        state: "unknown",
        attempt: 2,
        error_json: JSON.stringify({ code: "boom" }),
        request_json: "{}",
        updated_at: 0,
      },
    ] as unknown as WorkUnitEffect[];

    const report = environmentBlockedReport(unit, effects);

    expect(report).toMatchObject({
      unitId: "unit-f",
      cellId: "cell-f",
      stateBefore: "FAILED",
      stateAfter: "FAILED",
      outcome: "needs_human",
    });
    expect(report.effects[0]).toMatchObject({
      kind: "backend_complete",
      state: "unknown",
      attempt: 2,
      error: { code: "boom" },
    });
    expect(report.nextActions.map((action) => action.tool)).toContain("swarm_reconcile");
    expect(report.nextActions.map((action) => action.tool)).not.toContain("swarm_spawn_retry");
  });
});

const CALL_CONTEXT = {
  sessionID: "ses_test",
  agent: "swarm/swarm-coordinator",
  messageID: "msg-test",
  id: "call-test",
} as const;

const AGENTS: readonly FakeAgentInfo[] = [{
  id: "swarm/swarm-coordinator",
  name: "swarm-coordinator",
  description: "",
  mode: "primary",
  hidden: false,
  permissions: [],
} as FakeAgentInfo];

async function toolHarness(
  db: Awaited<ReturnType<typeof seedUnit>>,
  ports: FakePorts,
): Promise<(input: unknown) => Promise<unknown>> {
  const workUnit = await setupWorkUnitRuntime(db, { projectID: "proj", effectPorts: () => ports });
  const ctx = createFakeContext({ agents: AGENTS, projectId: "proj" });
  const runtime: SwarmxRuntime = {
    runTool: () => Promise.resolve({}),
    listAgents: () => ctx.agent.list(),
    store: createMissionStateStore(ctx.storage, { projectID: "proj" }),
    projectID: "proj",
    projectPath: PROJECT_PATH,
    sessionID: "ses_test",
    workUnit,
  };
  await registerTools(ctx as unknown as ToolContextLike, runtime);
  const editor = ctx.createEditor();
  ctx.captures.toolTransforms[0]?.(editor);
  const tool = editor.get("swarm_reconcile");
  if (tool === undefined) throw new Error("swarm_reconcile is not registered");
  return async (input: unknown) => (await tool.execute(input, CALL_CONTEXT)).output;
}

describe("swarm_reconcile tool", () => {
  test("returns the snake_case payload with next_actions and filters by cell_id", async () => {
    const db = await seedUnit(
      [{ effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_REQUEST, state: "unknown" }],
      { project: "proj", sessionId: "ses_test" },
    );
    const call = await toolHarness(
      db,
      fakePorts({ cells: [{ status: "open" }], tool: async () => { throw new Error("socket hang up"); } }),
    );

    const output = (await call({ cell_id: "cell-1" })) as {
      units: Array<Record<string, unknown>>;
    };

    expect(output.units).toHaveLength(1);
    expect(output.units[0]).toMatchObject({
      unit_id: "unit-1",
      cell_id: "cell-1",
      state_before: "PUBLISHING",
      state_after: "PUBLISHING",
      outcome: "retry_later",
    });
    expect(Array.isArray(output.units[0]?.next_actions)).toBe(true);
    const effects = output.units[0]?.effects as Array<Record<string, unknown>>;
    expect(effects[0]).toMatchObject({ kind: "backend_complete", state: "unknown", attempt: 1 });
  });

  test("returns an empty unit list when nothing is stuck, and repairs only on request", async () => {
    const db = await seedUnit([], { project: "proj", sessionId: "ses_test", unitState: "PUBLISHING", fence: 4 });
    await db.query("UPDATE swarmx_work_units SET state = 'DONE' WHERE id = 'unit-1'");
    const call = await toolHarness(db, fakePorts());

    const reported = (await call({})) as {
      units: unknown[];
      leases: unknown[];
      mission: Record<string, unknown>;
      projection: { mode: string; repaired: boolean; drift: unknown[] };
    };
    expect(reported.units).toEqual([]);
    expect(reported.leases).toEqual([]);
    expect(reported.mission).toEqual({
      mission_id: "mission",
      state_before: "OPEN",
      state_after: "OPEN",
      replayed: false,
      blocked: false,
    });
    // Repair is destructive, so a bare call only reports the drift.
    expect(reported.projection.mode).toBe("report");
    expect(reported.projection.repaired).toBe(false);
    expect(reported.projection.drift.length).toBeGreaterThan(0);

    const repaired = (await call({ mode: "repair" })) as { projection: typeof reported.projection };
    expect(repaired.projection).toMatchObject({ mode: "repair", repaired: true, drift: [] });
  });
});
