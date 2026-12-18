/**
 * Task 12 — native `swarm_status`. The legacy V1 shape is preserved (golden
 * fixture captured from the real tool), with `units[]` and a per-cell
 * `derived_status` read from the ledger over Hive.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createInMemorySwarmMailLibSQL, type DatabaseAdapter } from "swarm-mail";

import { createSwarmxPlugin } from "../src/index";
import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import { createMission } from "../src/workunit/mission";
import type { WorkUnitState } from "../src/workunit/schema";
import { createFakeContext } from "./helpers";

const PROJECT = "proj";
const SESSION = "ses-1";

const AGENTS = [
  { id: "swarm/swarm-coordinator", name: "swarm-coordinator", mode: "primary" as const, hidden: false, permissions: [] },
  { id: "swarm/swarm-worker", name: "swarm-worker", mode: "subagent" as const, hidden: false, permissions: [] },
];

const GOLDEN = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures", "legacy-swarm-status.shape.json"), "utf8"),
) as { top_level_keys: string[]; subtask_keys: string[] };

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
  readonly tool: {
    execute(
      args: Record<string, unknown>,
      context: Record<string, unknown>,
    ): Promise<{ output?: unknown; content?: unknown }>;
  };
}

async function createRig(): Promise<Rig> {
  const swarmMail = await createInMemorySwarmMailLibSQL(`swarm-status-${rigCounter++}`);
  const db = await swarmMail.getDatabase();
  databases.push(db);
  const projectPath = await mkdtemp(join(tmpdir(), "swarmx-swarm-status-"));
  projects.push(projectPath);
  const path = asProjectPath(projectPath)!;
  await hiveFor(db, path).runMigrations(path);

  const ctx = createFakeContext({ projectId: PROJECT, projectPath, agents: AGENTS });
  const plugin = createSwarmxPlugin({ workUnitDatabase: async () => db });
  await plugin.setup(ctx as never);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const transform = ctx.captures.toolTransforms[0];
  if (transform === undefined) throw new Error("the plugin registered no tool transform");
  const editor = ctx.createEditor();
  transform(editor);
  const tool = editor.list().find((entry) => entry.name === "swarm_status");
  if (tool === undefined) throw new Error("swarm_status is not registered");
  return { db, projectPath, tool };
}

function context(sessionID = SESSION): Record<string, unknown> {
  return { sessionID, agent: "swarm/swarm-coordinator", messageID: "m", id: `call-${sessionID}` };
}

async function seedEpic(rig: Rig, titles: string[]): Promise<{ epicID: string; cellIDs: string[] }> {
  const path = asProjectPath(rig.projectPath)!;
  const hive = hiveFor(rig.db, path);
  const epic = await hive.createCell(path, { title: "epic", type: "epic" }, path);
  const cellIDs: string[] = [];
  for (const title of titles) {
    const cell = await hive.createCell(path, { title, type: "task", parent_id: epic.id }, path);
    cellIDs.push(cell.id);
  }
  return { epicID: epic.id, cellIDs };
}

async function seedUnit(
  rig: Rig,
  input: {
    id: string;
    missionPk: string;
    cellID: string;
    state: WorkUnitState;
    evidence?: string[];
    worker?: string;
  },
): Promise<void> {
  const evidence =
    input.evidence === undefined ? null : JSON.stringify({ filesTouched: input.evidence });
  await rig.db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, worker_agent, evidence_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, 4, ?, ?, 0, 0)`,
    [
      input.id,
      PROJECT,
      input.missionPk,
      `call-${input.id}`,
      input.cellID,
      `idem-${input.id}`,
      input.state,
      input.worker ?? "swarm/swarm-worker",
      evidence,
    ],
  );
}

interface StatusAgent {
  bead_id: string;
  agent_name: string;
  status: string;
  files: string[];
  derived_status: string;
}

interface StatusOutput {
  epic_id: string;
  total_agents: number;
  running: number;
  completed: number;
  failed: number;
  blocked: number;
  agents: StatusAgent[];
  last_update: string;
  message_count: number;
  progress_percent: number;
  units: Array<{
    unit_id: string;
    cell_id: string;
    attempt: number;
    state: string;
    worker_agent: string | null;
    files_touched: string[];
    effects: unknown[];
  }>;
}

async function statusOf(rig: Rig, epicID: string): Promise<StatusOutput> {
  const result = await rig.tool.execute({ epic_id: epicID, project_key: "ignored" }, context());
  return result.output as StatusOutput;
}

describe("swarm_status legacy shape", () => {
  test("keeps every legacy top-level and subtask key", async () => {
    const rig = await createRig();
    const { epicID, cellIDs } = await seedEpic(rig, ["one", "two"]);

    const output = await statusOf(rig, epicID);
    for (const key of GOLDEN.top_level_keys) expect(Object.keys(output)).toContain(key);
    expect(output.agents).toHaveLength(2);
    expect(output.agents.map((agent) => agent.bead_id)).toEqual(cellIDs);
    for (const agent of output.agents) {
      for (const key of GOLDEN.subtask_keys) expect(Object.keys(agent)).toContain(key);
      expect(Object.keys(agent)).toContain("derived_status");
    }
    expect(output.units).toEqual([]);
  });
});

describe("swarm_status reads the ledger over Hive", () => {
  test("a submitted unit shows its evidence files and in_review", async () => {
    const rig = await createRig();
    const { epicID, cellIDs } = await seedEpic(rig, ["api"]);
    const mission = await createMission(rig.db, {
      project: PROJECT,
      sessionId: SESSION,
      missionId: "m1",
      allowNonCanonicalId: true,
      epicId: epicID,
      mode: "dev",
      budgetPolicy: { total: 10, perCellIterations: 2, workerShare: null, version: 1 },
    });
    await seedUnit(rig, {
      id: "unit-api",
      missionPk: mission.id,
      cellID: cellIDs[0]!,
      state: "SUBMITTED",
      evidence: ["a.ts"],
    });

    const output = await statusOf(rig, epicID);
    const agent = output.agents.find((candidate) => candidate.bead_id === cellIDs[0])!;
    expect(agent.files).toEqual(["a.ts"]);
    expect(agent.derived_status).toBe("in_review");
    expect(agent.status).not.toBe("pending");

    const unit = output.units.find((candidate) => candidate.unit_id === "unit-api")!;
    expect(unit).toMatchObject({
      cell_id: cellIDs[0],
      attempt: 1,
      state: "SUBMITTED",
      worker_agent: "swarm/swarm-worker",
      files_touched: ["a.ts"],
    });
    expect(unit.effects).toEqual([]);
  });

  test("a publishing unit reports finalizing", async () => {
    const rig = await createRig();
    const { epicID, cellIDs } = await seedEpic(rig, ["publish"]);
    const mission = await createMission(rig.db, {
      project: PROJECT,
      sessionId: SESSION,
      missionId: "m1",
      allowNonCanonicalId: true,
      epicId: epicID,
      mode: "dev",
      budgetPolicy: { total: 10, perCellIterations: 2, workerShare: null, version: 1 },
    });
    await seedUnit(rig, {
      id: "unit-publish",
      missionPk: mission.id,
      cellID: cellIDs[0]!,
      state: "PUBLISHING",
      evidence: ["b.ts"],
    });

    const agent = (await statusOf(rig, epicID)).agents[0]!;
    expect(agent.derived_status).toBe("finalizing");
    expect(agent.files).toEqual(["b.ts"]);
  });

  test("a cell without a unit follows its Hive status", async () => {
    const rig = await createRig();
    const { epicID, cellIDs } = await seedEpic(rig, ["closed", "open"]);
    const path = asProjectPath(rig.projectPath)!;
    await hiveFor(rig.db, path).closeCell(path, cellIDs[0]!, "done", {}, path);

    const output = await statusOf(rig, epicID);
    const closed = output.agents.find((agent) => agent.bead_id === cellIDs[0])!;
    const open = output.agents.find((agent) => agent.bead_id === cellIDs[1])!;
    expect(closed.derived_status).toBe("done");
    expect(open.derived_status).toBe("not_started");
    expect(open.files).toEqual([]);
  });

  test("an unknown epic fails with a conflict that names it", async () => {
    const rig = await createRig();
    await expect(
      rig.tool.execute({ epic_id: "cell-missing", project_key: "ignored" }, context()),
    ).rejects.toThrow(/unknown epic cell-missing/);
  });
});
