/**
 * Task 13 — `swarm_mission_status` lists cells with derived status, Hive
 * blockers and next actions, while other sessions keep the legacy shape.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createInMemorySwarmMailLibSQL, type DatabaseAdapter } from "swarm-mail";

import { createSwarmxPlugin } from "../src/index";
import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import { derivedCellStatus, type DerivedStatus } from "../src/workunit/derived-status";
import { createMission } from "../src/workunit/mission";
import type { WorkUnitState } from "../src/workunit/schema";
import { createFakeContext } from "./helpers";

const PROJECT = "proj";
const SESSION = "ses-1";
const OTHER_SESSION = "ses-other";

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
  const swarmMail = await createInMemorySwarmMailLibSQL(`mission-status-${rigCounter++}`);
  const db = await swarmMail.getDatabase();
  databases.push(db);
  const projectPath = await mkdtemp(join(tmpdir(), "swarmx-mission-status-"));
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
  const tool = editor.list().find((entry) => entry.name === "swarm_mission_status");
  if (tool === undefined) throw new Error("swarm_mission_status is not registered");
  return { db, projectPath, tool };
}

function context(sessionID = SESSION): Record<string, unknown> {
  return { sessionID, agent: "swarm/swarm-coordinator", messageID: "m", id: `call-${sessionID}` };
}

async function seedHiveCell(
  db: DatabaseAdapter,
  projectPath: string,
  input: { id?: string; title: string; parentID: string; close?: boolean },
): Promise<string> {
  const path = asProjectPath(projectPath)!;
  const hive = hiveFor(db, path);
  const cell = await hive.createCell(
    path,
    { title: input.title, type: "task", parent_id: input.parentID },
    path,
  );
  if (input.close === true) await hive.closeCell(path, cell.id, "done", {}, path);
  return cell.id;
}

async function seedUnit(
  db: DatabaseAdapter,
  input: { id: string; missionPk: string; cellID: string; state: WorkUnitState; worker?: string },
): Promise<void> {
  await db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, worker_agent, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, 4, ?, 0, 0)`,
    [input.id, PROJECT, input.missionPk, `call-${input.id}`, input.cellID, `idem-${input.id}`, input.state, input.worker ?? "swarm/swarm-worker"],
  );
}

interface MissionRow {
  sessionID: string;
  attempts: number;
  counts: unknown;
  state: string;
  outcome: string | null;
  closeIntent: string | null;
  reason?: string;
  consolidation?: { status: string; cell_id: string };
  cells?: Array<{
    cell_id: string;
    derived_status: string;
    unit_state?: string;
    effects: unknown[];
    blocked_by: string[];
    next_actions: Array<{ tool: string }>;
  }>;
  next_actions?: Array<{ tool: string }>;
}

function missionRow(output: unknown, sessionID = SESSION): MissionRow {
  const missions = (output as { missions: MissionRow[] }).missions;
  const row = missions.find((candidate) => candidate.sessionID === sessionID);
  if (row === undefined) throw new Error(`no mission row for ${sessionID}`);
  return row;
}

describe("swarm_mission_status cells", () => {
  test("exposes mission close details and persisted consolidation", async () => {
    const rig = await createRig();
    const first = await createMission(rig.db, {
      project: PROJECT,
      sessionId: SESSION,
      missionId: "m1",
      allowNonCanonicalId: true,
      mode: "dev",
      budgetPolicy: { total: 10, perCellIterations: 2, workerShare: null, version: 1 },
    });
    await rig.db.query(
      `UPDATE swarmx_missions SET state = ?, outcome = ?, close_intent = ?, meta_json = ? WHERE id = ?`,
      [
        "CANCELLED",
        "cancelled",
        "cancel",
        JSON.stringify({ cancel: { reason: `Mission de facto réussie${"x".repeat(600)}` } }),
        first.id,
      ],
    );

    const second = await createMission(rig.db, {
      project: PROJECT,
      sessionId: "ses-consolidation",
      missionId: "m2",
      allowNonCanonicalId: true,
      mode: "dev",
      budgetPolicy: { total: 10, perCellIterations: 2, workerShare: null, version: 1 },
    });
    await rig.db.query(
      `UPDATE swarmx_missions SET consolidation_json = ? WHERE id = ?`,
      [JSON.stringify({ epicID: "e", cellID: "c", status: "ready", createdAt: 1 }), second.id],
    );

    const output = (await rig.tool.execute({}, context())).output;
    const canceled = missionRow(output, SESSION);
    expect(canceled.reason).toHaveLength(500);
    expect(canceled).toMatchObject({
      state: "CANCELLED",
      outcome: "cancelled",
      closeIntent: "cancel",
      reason: expect.stringContaining("Mission de facto réussie"),
    });
    expect(canceled.consolidation).toBeUndefined();
    expect(missionRow(output, "ses-consolidation").consolidation).toEqual({ status: "ready", cell_id: "c" });
  });

  test("ignores malformed mission metadata and keeps missing close fields null", async () => {
    const rig = await createRig();
    const mission = await createMission(rig.db, {
      project: PROJECT,
      sessionId: SESSION,
      missionId: "m1",
      allowNonCanonicalId: true,
      mode: "dev",
      budgetPolicy: { total: 10, perCellIterations: 2, workerShare: null, version: 1 },
    });
    await rig.db.query(`UPDATE swarmx_missions SET meta_json = ? WHERE id = ?`, ["{invalid", mission.id]);

    const row = missionRow((await rig.tool.execute({}, context())).output);
    expect(row).toMatchObject({ outcome: null, closeIntent: null });
    expect(row.reason).toBeUndefined();
  });

  test("derives each cell status, lists blockers and next actions", async () => {
    const rig = await createRig();
    const hive = hiveFor(rig.db, asProjectPath(rig.projectPath)!);
    const epic = await hive.createCell(
      asProjectPath(rig.projectPath)!,
      { title: "epic", type: "epic" },
      asProjectPath(rig.projectPath)!,
    );
    const mission = await createMission(rig.db, {
      project: PROJECT,
      sessionId: SESSION,
      missionId: "m1",
      allowNonCanonicalId: true,
      epicId: epic.id,
      mode: "dev",
      budgetPolicy: { total: 10, perCellIterations: 2, workerShare: null, version: 1 },
    });
    const doneCell = await seedHiveCell(rig.db, rig.projectPath, { title: "done", parentID: epic.id, close: true });
    const busyCell = await seedHiveCell(rig.db, rig.projectPath, { title: "busy", parentID: epic.id });
    const blockedCell = await seedHiveCell(rig.db, rig.projectPath, { title: "blocked", parentID: epic.id });
    const idleCell = await seedHiveCell(rig.db, rig.projectPath, { title: "idle", parentID: epic.id });
    const path = asProjectPath(rig.projectPath)!;
    await hive.addDependency(path, blockedCell, busyCell, "blocks", {}, path);

    await seedUnit(rig.db, { id: "unit-done", missionPk: mission.id, cellID: doneCell, state: "DONE" });
    await seedUnit(rig.db, { id: "unit-busy", missionPk: mission.id, cellID: busyCell, state: "PUBLISHING" });

    const result = await rig.tool.execute({}, context());
    const row = missionRow(result.output);
    const cells = row.cells ?? [];
    expect(cells.map((cell) => cell.cell_id)).toEqual(
      [blockedCell, busyCell, doneCell, idleCell].sort((left, right) => left.localeCompare(right)),
    );

    const byId = new Map(cells.map((cell) => [cell.cell_id, cell]));
    expect(byId.get(doneCell)).toMatchObject({ derived_status: "done", unit_state: "DONE" });
    expect(byId.get(busyCell)).toMatchObject({ derived_status: "finalizing", unit_state: "PUBLISHING" });
    expect(byId.get(busyCell)?.next_actions.map((action) => action.tool)).toContain("swarm_reconcile");
    expect(byId.get(blockedCell)).toMatchObject({ derived_status: "blocked_by", blocked_by: [busyCell] });
    expect(byId.get(blockedCell)?.unit_state).toBeUndefined();
    expect(byId.get(blockedCell)?.next_actions).toEqual([]);
    expect(byId.get(idleCell)).toMatchObject({ derived_status: "not_started", blocked_by: [] });
    // Not every cell is done and none needs changes: no mission-level action.
    expect(row.next_actions).toBeUndefined();
  });

  test("all cells done gives swarm_finish at mission level", async () => {
    const rig = await createRig();
    const path = asProjectPath(rig.projectPath)!;
    const hive = hiveFor(rig.db, path);
    const epic = await hive.createCell(path, { title: "epic", type: "epic" }, path);
    const mission = await createMission(rig.db, {
      project: PROJECT,
      sessionId: SESSION,
      missionId: "m1",
      allowNonCanonicalId: true,
      epicId: epic.id,
      mode: "dev",
      budgetPolicy: { total: 10, perCellIterations: 2, workerShare: null, version: 1 },
    });
    const first = await seedHiveCell(rig.db, rig.projectPath, { title: "a", parentID: epic.id, close: true });
    const second = await seedHiveCell(rig.db, rig.projectPath, { title: "b", parentID: epic.id, close: true });
    await seedUnit(rig.db, { id: "unit-a", missionPk: mission.id, cellID: first, state: "DONE" });
    await seedUnit(rig.db, { id: "unit-b", missionPk: mission.id, cellID: second, state: "DONE" });

    const row = missionRow((await rig.tool.execute({}, context())).output);
    expect(row.cells?.map((cell) => cell.derived_status)).toEqual(["done", "done"]);
    expect(row.next_actions?.map((action) => action.tool)).toEqual(["swarm_finish"]);
  });

  test("other sessions keep the legacy shape", async () => {
    const rig = await createRig();
    const path = asProjectPath(rig.projectPath)!;
    const hive = hiveFor(rig.db, path);
    const epic = await hive.createCell(path, { title: "epic", type: "epic" }, path);
    const mine = await createMission(rig.db, {
      project: PROJECT,
      sessionId: SESSION,
      missionId: "m1",
      allowNonCanonicalId: true,
      epicId: epic.id,
      mode: "dev",
      budgetPolicy: { total: 10, perCellIterations: 2, workerShare: null, version: 1 },
    });
    const theirs = await createMission(rig.db, {
      project: PROJECT,
      sessionId: OTHER_SESSION,
      missionId: "m2",
      allowNonCanonicalId: true,
      mode: "dev",
      budgetPolicy: { total: 10, perCellIterations: 2, workerShare: null, version: 1 },
    });
    const cell = await seedHiveCell(rig.db, rig.projectPath, { title: "a", parentID: epic.id });
    await seedUnit(rig.db, { id: "unit-mine", missionPk: mine.id, cellID: cell, state: "PUBLISHING" });
    await seedUnit(rig.db, { id: "unit-theirs", missionPk: theirs.id, cellID: "cell-other", state: "DONE" });

    const output = (await rig.tool.execute({}, context())).output;
    expect(missionRow(output, SESSION).cells).toBeDefined();
    const other = missionRow(output, OTHER_SESSION);
    expect(other.cells).toBeUndefined();
    expect(other.next_actions).toBeUndefined();
    expect(other.attempts).toBe(1);
    expect(other.counts).toBeDefined();
  });
});

describe("derivedCellStatus", () => {
  const cases: Array<[WorkUnitState, DerivedStatus]> = [
    ["APPROVED", "finalizing"],
    ["PUBLISHING", "finalizing"],
    ["RETURNING", "finalizing"],
    ["SUBMITTED", "in_review"],
    ["IN_REVIEW", "in_review"],
    ["RESERVED", "running"],
    ["BOUND", "running"],
    ["CHANGES_REQUESTED", "needs_changes"],
    ["DONE", "done"],
    ["REJECTED", "failed"],
    ["CANCELLED", "failed"],
    ["ABANDONED", "failed"],
    ["REVOKED", "failed"],
    ["FAILED", "failed"],
  ];

  test("maps every unit state", () => {
    for (const [state, expected] of cases) {
      expect(derivedCellStatus({ hiveStatus: "open", unit: { state }, blockedBy: [] })).toBe(expected);
    }
  });

  test("falls back to Hive, then to blockers", () => {
    expect(derivedCellStatus({ hiveStatus: "closed", unit: null, blockedBy: [] })).toBe("done");
    expect(derivedCellStatus({ hiveStatus: "open", unit: null, blockedBy: [] })).toBe("not_started");
    expect(derivedCellStatus({ hiveStatus: null, unit: null, blockedBy: [] })).toBe("not_started");
    expect(derivedCellStatus({ hiveStatus: "open", unit: null, blockedBy: ["cell-x"] })).toBe("blocked_by");
  });
});
