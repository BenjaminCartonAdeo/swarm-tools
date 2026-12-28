/**
 * Task 4 — `swarm_finish` on an unsuccessful mission.
 *
 * The close rule is honest: a mission with zero completed work cells may finish
 * without a consolidation, a partially completed mission is refused with both
 * legal actions named, and an abandon records why in `meta_json.cancel`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createInMemorySwarmMailLibSQL, type DatabaseAdapter } from "swarm-mail";

import { createSwarmxPlugin } from "../src/index";
import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import { createMission } from "../src/workunit/mission";
import { beginMissionClose } from "../src/workunit/store";
import { closeIntentForFinish } from "../src/tools/budget";
import type { WorkUnitState } from "../src/workunit/schema";
import { createFakeContext } from "./helpers";

const PROJECT = "proj";
const SESSION = "ses-1";
const CONSOLIDATION_CELL = "cell-consolidate";

const AGENTS = [
  { id: "swarm/swarm-coordinator", name: "swarm-coordinator", mode: "primary" as const, hidden: false, permissions: [] },
  { id: "swarm/swarm-worker", name: "swarm-worker", mode: "subagent" as const, hidden: false, permissions: [] },
];

const databases: DatabaseAdapter[] = [];
const projects: string[] = [];
let rigCounter = 0;

afterEach(async () => {
  for (const db of databases.splice(0)) await db.close?.();
  for (const path of projects.splice(0)) await rm(path, { recursive: true, force: true });
});

interface Rig {
  readonly db: DatabaseAdapter;
  readonly projectPath: string;
  readonly tool: { execute(args: Record<string, unknown>, context: Record<string, unknown>): Promise<{ output?: unknown }> };
}

async function createRig(): Promise<Rig> {
  const swarmMail = await createInMemorySwarmMailLibSQL(`finish-paths-${rigCounter++}`);
  const db = await swarmMail.getDatabase();
  databases.push(db);
  const projectPath = await mkdtemp(join(tmpdir(), "swarmx-finish-paths-"));
  projects.push(projectPath);
  const path = asProjectPath(projectPath)!;
  await hiveFor(db, path).runMigrations(path);

  const ctx = createFakeContext({ projectId: PROJECT, projectPath, agents: AGENTS });
  const plugin = createSwarmxPlugin({ workUnitDatabase: async () => db });
  await plugin.setup(ctx as never);
  // Let the startup drain settle before seeding missions; it must see none.
  await new Promise((resolve) => setTimeout(resolve, 20));

  const transform = ctx.captures.toolTransforms[0];
  if (transform === undefined) throw new Error("the plugin registered no tool transform");
  const editor = ctx.createEditor();
  transform(editor);
  const tool = editor.list().find((entry) => entry.name === "swarm_finish");
  if (tool === undefined) throw new Error("swarm_finish is not registered");
  return { db, projectPath, tool };
}

function context(): Record<string, unknown> {
  return { sessionID: SESSION, agent: "swarm/swarm-coordinator", messageID: "m", id: "call-finish" };
}

async function seedHiveCell(
  rig: Rig,
  input: { title: string; parentID: string; closeReason?: string },
): Promise<string> {
  const path = asProjectPath(rig.projectPath)!;
  const hive = hiveFor(rig.db, path);
  const cell = await hive.createCell(path, { title: input.title, type: "task", parent_id: input.parentID }, path);
  if (input.closeReason !== undefined) await hive.closeCell(path, cell.id, input.closeReason, {}, path);
  return cell.id;
}

async function seedEpic(rig: Rig): Promise<string> {
  const path = asProjectPath(rig.projectPath)!;
  const epic = await hiveFor(rig.db, path).createCell(path, { title: "epic", type: "epic" }, path);
  return epic.id;
}

async function seedMission(rig: Rig, epicID: string) {
  return createMission(rig.db, {
    project: PROJECT,
    sessionId: SESSION,
    missionId: "m1",
    allowNonCanonicalId: true,
    epicId: epicID,
    mode: "dev",
    budgetPolicy: { total: 20, perCellIterations: 2, workerShare: null, version: 1 },
    consolidation: { epicID, cellID: CONSOLIDATION_CELL, status: "ready", createdAt: 0 },
  });
}

async function seedUnit(
  rig: Rig,
  input: { id: string; missionPk: string; cellID: string; state: WorkUnitState },
): Promise<void> {
  await rig.db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, worker_agent, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, 4, ?, 0, 0)`,
    [input.id, PROJECT, input.missionPk, `call-${input.id}`, input.cellID, `idem-${input.id}`, input.state, "swarm/swarm-worker"],
  );
}

async function missionRow(db: DatabaseAdapter, missionPk: string): Promise<{ state: string; meta_json: string | null }> {
  const result = await db.query("SELECT state, meta_json FROM swarmx_missions WHERE id = ?", [missionPk]);
  const row = result.rows[0] as { state: string; meta_json: string | null } | undefined;
  if (row === undefined) throw new Error(`no mission row for ${missionPk}`);
  return row;
}

describe("swarm_finish on an unsuccessful mission", () => {
  test("a technical abandon maps to abandon, a voluntary one to cancel", () => {
    expect(closeIntentForFinish(false)).toBe("finish");
    expect(closeIntentForFinish(true)).toBe("cancel");
    expect(closeIntentForFinish(true, "user")).toBe("cancel");
    expect(closeIntentForFinish(true, "blocked")).toBe("abandon");
  });

  test("a mission with no completed work may finish without consolidation", async () => {
    const rig = await createRig();
    const epicID = await seedEpic(rig);
    const mission = await seedMission(rig, epicID);
    // One reviewed-and-refused cell (the NO-GO review of the production incident)
    // plus four cells that were never dispatched: zero completed work cells.
    const refused = await seedHiveCell(rig, { title: "nogo", parentID: epicID, closeReason: "rejected" });
    await seedUnit(rig, { id: "unit-nogo", missionPk: mission.id, cellID: refused, state: "CHANGES_REQUESTED" });
    for (const title of ["idle-1", "idle-2", "idle-3", "idle-4"]) {
      await seedHiveCell(rig, { title, parentID: epicID });
    }

    const result = await rig.tool.execute({ reason: "NO-GO" }, context());
    // P2 (plan §3.2): a finish that delivered nothing is CLOSED_INCOMPLETE, not FINISHED.
    expect(result.output).toMatchObject({ finished: true, active: false, state: "CLOSED_INCOMPLETE", outcome: "incomplete" });
    expect((await missionRow(rig.db, mission.id)).state).toBe("CLOSED_INCOMPLETE");
  });

  test("a partially completed mission closes CLOSED_INCOMPLETE without consolidation", async () => {
    const rig = await createRig();
    const epicID = await seedEpic(rig);
    const mission = await seedMission(rig, epicID);
    const done = await seedHiveCell(rig, { title: "done", parentID: epicID, closeReason: "done" });
    await seedUnit(rig, { id: "unit-done", missionPk: mission.id, cellID: done, state: "DONE" });
    for (const title of ["refused-1", "refused-2", "refused-3", "refused-4"]) {
      const cell = await seedHiveCell(rig, { title, parentID: epicID });
      await seedUnit(rig, { id: `unit-${title}`, missionPk: mission.id, cellID: cell, state: "CHANGES_REQUESTED" });
    }

    const result = await rig.tool.execute({}, context());
    expect(result.output).toMatchObject({ finished: true, state: "CLOSED_INCOMPLETE", outcome: "incomplete" });
    expect((await missionRow(rig.db, mission.id)).state).toBe("CLOSED_INCOMPLETE");
  });

  test("a closed cell whose reason negates completion does not count as done", async () => {
    const rig = await createRig();
    const epicID = await seedEpic(rig);
    const mission = await seedMission(rig, epicID);
    // "incomplete verification" / "not done" / an empty reason must not read as done.
    const incomplete = await seedHiveCell(rig, { title: "incomplete", parentID: epicID, closeReason: "incomplete verification" });
    const notDone = await seedHiveCell(rig, { title: "not-done", parentID: epicID, closeReason: "not done" });
    const blank = await seedHiveCell(rig, { title: "blank", parentID: epicID, closeReason: "" });
    for (const cell of [incomplete, notDone, blank]) {
      await seedUnit(rig, { id: `unit-${cell}`, missionPk: mission.id, cellID: cell, state: "CHANGES_REQUESTED" });
    }
    await seedHiveCell(rig, { title: "idle-1", parentID: epicID });
    await seedHiveCell(rig, { title: "idle-2", parentID: epicID });

    const result = await rig.tool.execute({ reason: "NO-GO" }, context());
    // P2 (plan §3.2): no cell was delivered, so the mission closes incomplete.
    expect(result.output).toMatchObject({ finished: true, state: "CLOSED_INCOMPLETE", outcome: "incomplete" });
  });

  test("a fully completed mission is told the consolidation is the remaining action", async () => {
    const rig = await createRig();
    const epicID = await seedEpic(rig);
    const mission = await seedMission(rig, epicID);
    for (const title of ["a", "b", "c", "d", "e"]) {
      const cell = await seedHiveCell(rig, { title, parentID: epicID, closeReason: "done" });
      await seedUnit(rig, { id: `unit-${title}`, missionPk: mission.id, cellID: cell, state: "DONE" });
    }

    const error = await rig.tool.execute({}, context()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("All 5 work cells are complete");
    expect(message).toContain(`complete the epic consolidation cell (${CONSOLIDATION_CELL})`);
    expect(message).not.toContain("complete the remaining cells ()");
    expect(message).toContain('Repair the consolidation dispatch first (freeze its spec / fix its agent)');
    expect(message).toContain('swarm_finish({ abandon: true, reason_code: "blocked", reason:');
    expect((await missionRow(rig.db, mission.id)).state).toBe("OPEN");
  });

  test("abandon persists reason and actor in meta_json", async () => {
    const rig = await createRig();
    const epicID = await seedEpic(rig);
    const mission = await seedMission(rig, epicID);
    await rig.db.query("UPDATE swarmx_missions SET meta_json = ? WHERE id = ?", [
      JSON.stringify({ flags: ["no_consolidate"], jira_key: "SPOM-1" }),
      mission.id,
    ]);
    const live = await seedHiveCell(rig, { title: "live", parentID: epicID });
    await seedUnit(rig, { id: "unit-live", missionPk: mission.id, cellID: live, state: "RESERVED" });

    const result = await rig.tool.execute({ abandon: true, reason_code: "blocked", reason: "NO-GO: 12 blockers" }, context());
    expect(result.output).toMatchObject({ finished: true, state: "ABANDONED", outcome: "abandoned" });
    const unitResult = await rig.db.query("SELECT state FROM swarmx_work_units WHERE id = ?", ["unit-live"]);
    expect((unitResult.rows[0] as { state: string }).state).toBe("ABANDONED");

    const row = await missionRow(rig.db, mission.id);
    expect(JSON.parse(String(row.meta_json))).toMatchObject({
      flags: ["no_consolidate"],
      jira_key: "SPOM-1",
      cancel: { reason: "NO-GO: 12 blockers", actor: SESSION, at: expect.any(Number) },
    });
  });

  test("abandon escalates a closing finish and cascades its live units", async () => {
    const rig = await createRig();
    const epicID = await seedEpic(rig);
    const mission = await seedMission(rig, epicID);
    const live = await seedHiveCell(rig, { title: "live", parentID: epicID });
    await seedUnit(rig, { id: "unit-live", missionPk: mission.id, cellID: live, state: "RESERVED" });

    await beginMissionClose(rig.db, {
      missionPk: mission.id,
      expectedFence: Number(mission.fence),
      ownerSessionId: SESSION,
      intent: "finish",
      actor: SESSION,
    });
    expect((await missionRow(rig.db, mission.id)).state).toBe("CLOSING");

    const result = await rig.tool.execute(
      { abandon: true, reason_code: "blocked", reason: "blocked by a live unit" },
      context(),
    );
    expect(result.output).toMatchObject({ finished: true, state: "ABANDONED", outcome: "abandoned" });
    const unitResult = await rig.db.query("SELECT state FROM swarmx_work_units WHERE id = ?", ["unit-live"]);
    expect((unitResult.rows[0] as { state: string }).state).toBe("ABANDONED");
  });

  test("an abandon without a technical reason remains a voluntary cancellation", async () => {
    for (const reasonCode of [undefined, "user"]) {
      const rig = await createRig();
      const epicID = await seedEpic(rig);
      const mission = await seedMission(rig, epicID);
      const result = await rig.tool.execute({ abandon: true, ...(reasonCode === undefined ? {} : { reason_code: reasonCode }) }, context());
      expect(result.output).toMatchObject({ finished: true, state: "CANCELLED", outcome: "cancelled" });
      expect((await missionRow(rig.db, mission.id)).state).toBe("CANCELLED");
    }
  });

  test("finish leaves no cancel key behind", async () => {
    const rig = await createRig();
    const epicID = await seedEpic(rig);
    const mission = await seedMission(rig, epicID);
    await rig.db.query("UPDATE swarmx_missions SET meta_json = ? WHERE id = ?", [
      JSON.stringify({ flags: ["no_consolidate"] }),
      mission.id,
    ]);

    await rig.tool.execute({}, context());

    const row = await missionRow(rig.db, mission.id);
    expect(JSON.parse(String(row.meta_json))).toEqual({ flags: ["no_consolidate"] });
  });

  test("finish creates the frozen consolidation cell when all work cells are done", async () => {
    const rig = await createRig();
    const epicID = await seedEpic(rig);
    const mission = await createMission(rig.db, {
      project: PROJECT,
      sessionId: SESSION,
      missionId: "m2",
      allowNonCanonicalId: true,
      epicId: epicID,
      mode: "dev",
      budgetPolicy: { total: 20, perCellIterations: 2, workerShare: null, version: 1 },
    });
    await rig.db.query("UPDATE swarmx_missions SET consolidation_json = NULL WHERE id = ?", [mission.id]);
    for (const title of ["a", "b"]) {
      const cell = await seedHiveCell(rig, { title, parentID: epicID, closeReason: "done" });
      await seedUnit(rig, { id: `unit-${title}`, missionPk: mission.id, cellID: cell, state: "DONE" });
    }

    const error = await rig.tool.execute({}, context()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("consolidation required");
    const row = await rig.db.query("SELECT consolidation_json FROM swarmx_missions WHERE id = ?", [mission.id]);
    expect(JSON.parse(String((row.rows[0] as { consolidation_json: string }).consolidation_json))).toMatchObject({
      status: "ready",
      epicID,
    });
  });

  test("a delivered mission is never closed CANCELLED by an abandon", async () => {
    const rig = await createRig();
    const epicID = await seedEpic(rig);
    const mission = await seedMission(rig, epicID);
    for (const title of ["a", "b"]) {
      const cell = await seedHiveCell(rig, { title, parentID: epicID, closeReason: "done" });
      await seedUnit(rig, { id: `unit-${title}`, missionPk: mission.id, cellID: cell, state: "DONE" });
    }

    const error = await rig.tool.execute({ abandon: true, reason_code: "user" }, context()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("consolidation");
    const row = await missionRow(rig.db, mission.id);
    expect(row.state).toBe("OPEN");
  });

  test("finish with a reason persists it under meta_json.finish, not cancel", async () => {
    const rig = await createRig();
    const epicID = await seedEpic(rig);
    const mission = await seedMission(rig, epicID);
    await rig.db.query("UPDATE swarmx_missions SET meta_json = ? WHERE id = ?", [
      JSON.stringify({ flags: ["no_consolidate"], jira_key: "SPOM-1" }),
      mission.id,
    ]);

    const result = await rig.tool.execute({ reason: "NO-GO: 12 blockers" }, context());
    expect(result.output).toMatchObject({ finished: true, state: "FINISHED" });

    const row = await missionRow(rig.db, mission.id);
    const meta = JSON.parse(String(row.meta_json)) as {
      flags?: string[];
      jira_key?: string;
      cancel?: unknown;
      finish?: { reason?: string; actor?: string; at?: number };
    };
    expect(meta).toMatchObject({
      flags: ["no_consolidate"],
      jira_key: "SPOM-1",
      finish: { reason: "NO-GO: 12 blockers", actor: SESSION, at: expect.any(Number) },
    });
    expect(meta.cancel).toBeUndefined();
  });
});
