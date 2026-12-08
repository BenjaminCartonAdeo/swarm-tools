/**
 * Task 20 — mission creation service, in-process and idempotent.
 *
 * Everything runs against an in-memory swarm database with the Hive and
 * WorkUnit schemas applied, the same shape `hive-access.integration.test.ts`
 * uses. The contract under test: one epic, N children with their dependency
 * edges, one mission row carrying the budget and `meta_json`, N frozen specs
 * and N assignments — created once, and completed without duplicates by a
 * rerun or after an injected mid-creation failure.
 */
import { afterAll, describe, expect, test } from "bun:test";

import { createInMemorySwarmMailLibSQL, type DatabaseAdapter } from "swarm-mail";

import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import { createMissionFromDraft, missionDraftHash, type MissionDraft } from "../src/start/create";
import type { SwarmxRuntime } from "../src/types";
import { getMissionByPk } from "../src/workunit/mission";
import { setupWorkUnitRuntime } from "../src/workunit/ports";
import { listCellSpecs } from "../src/workunit/specs";

const PROJECT_PATH = asProjectPath("/tmp/swarmx-start-create")!;
const PROJECT = "project-1";
const SESSION = "session-1";

type InMemorySwarmMail = Awaited<ReturnType<typeof createInMemorySwarmMailLibSQL>>;

const databases: InMemorySwarmMail[] = [];
let seedCounter = 0;

async function seedRuntime(): Promise<{ db: DatabaseAdapter; runtime: SwarmxRuntime }> {
  const swarmMail = await createInMemorySwarmMailLibSQL(`start-create-${seedCounter++}`);
  databases.push(swarmMail);
  const db = await swarmMail.getDatabase();
  await hiveFor(db, PROJECT_PATH).runMigrations(PROJECT_PATH);
  const workUnit = await setupWorkUnitRuntime(db);
  return {
    db,
    runtime: {
      runTool: async () => {
        throw new Error("mission creation must not spawn a process");
      },
      workUnit,
    },
  };
}

afterAll(async () => {
  for (const database of databases) await database.close();
});

function draft(overrides: Partial<MissionDraft> = {}): MissionDraft {
  return {
    task: "Ship the mission service",
    mode: "dev",
    flags: {
      fast: false,
      auto: false,
      confirmOnly: false,
      grill: false,
      acceptRisk: false,
      maxSpawns: 6,
      maxIterations: 2,
    },
    jiraKey: "SPOM-5988",
    cells: [
      {
        key: "api",
        title: "API",
        description: "Serve the endpoint",
        files: ["src/api.ts"],
        depends_on: [],
        agent: "worker-api",
        kind: "work",
      },
      {
        key: "ui",
        title: "UI",
        description: "Render the view",
        files: ["src/ui.tsx"],
        depends_on: ["api"],
        kind: "work",
      },
      {
        key: "docs",
        title: "Docs",
        description: "Publish the notes",
        files: [],
        depends_on: ["api"],
        kind: "publish",
      },
    ],
    maxSpawns: 6,
    perCellIterations: 2,
    ...overrides,
  };
}

const AGENTS = { ui: "worker-ui", docs: "worker-docs" } as const;

const missionPkOf = (missionId: string): string => `mission:${PROJECT}:${SESSION}:${missionId}`;

/** A database that throws once on the spec insert for the given key. */
function failingSpecInsert(db: DatabaseAdapter, key: string): DatabaseAdapter {
  let remaining = 1;
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === "query") {
        return async (sql: string, params?: unknown[]) => {
          if (remaining > 0 && sql.includes("INSERT INTO swarmx_cell_specs") && params?.[2] === key) {
            remaining -= 1;
            throw new Error("injected failure while saving the second spec row");
          }
          return target.query(sql, params);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

describe("createMissionFromDraft", () => {
  test("creates one epic, N cells, dependency edges, the mission, specs and assignments", async () => {
    const { db, runtime } = await seedRuntime();
    const parsed = draft();
    const created = await createMissionFromDraft(runtime, {
      project: PROJECT,
      sessionId: SESSION,
      projectPath: PROJECT_PATH,
      draft: parsed,
      agents: AGENTS,
    });

    const hive = hiveFor(db, PROJECT_PATH);
    const epic = await hive.getCell(PROJECT_PATH, created.epicId);
    expect(epic).toMatchObject({ type: "epic", title: parsed.task, parent_id: null });
    expect(epic?.operation_id).toBe(`swarmx:${missionDraftHash(parsed)}:epic`);

    const children = await hive.queryCells(PROJECT_PATH, { parent_id: created.epicId });
    expect(children).toHaveLength(3);
    expect(children.map((cell) => cell.title).sort()).toEqual(["API", "Docs", "UI"]);

    const byKey = new Map(created.cells.map((cell) => [cell.key, cell]));
    expect(byKey.get("api")?.agent).toBe("worker-api");
    expect(byKey.get("ui")?.agent).toBe("worker-ui");
    expect(byKey.get("docs")?.agent).toBe("worker-docs");

    const apiDeps = await hive.getDependencies(PROJECT_PATH, byKey.get("ui")!.cellId);
    expect(apiDeps).toContainEqual(
      expect.objectContaining({ depends_on_id: byKey.get("api")!.cellId, relationship: "blocks" }),
    );

    const mission = await getMissionByPk(db, missionPkOf(created.missionId));
    expect(mission).not.toBeNull();
    expect(mission!.epic_id).toBe(created.epicId);
    expect(mission!.mode).toBe("dev");
    const budget = JSON.parse(String((mission as unknown as { budget_policy_json: string }).budget_policy_json));
    expect(budget).toEqual({ total: 6, perCellIterations: 2, workerShare: null, version: 1 });
    const meta = JSON.parse(String((mission as unknown as { meta_json: string }).meta_json));
    expect(meta).toMatchObject({ jira_key: "SPOM-5988", per_cell_iterations: 2 });

    const specs = await listCellSpecs(db, mission!.id);
    expect(specs).toHaveLength(3);
    for (const spec of specs) {
      expect(spec.spec.key).toBe(spec.specKey);
      expect(spec.renderedPrompt).toContain(spec.cellId);
      expect(spec.missionPk).toBe(mission!.id);
    }

    const assignments = await db.query(
      "SELECT cell_id, agent FROM swarmx_legacy_assignments WHERE mission_pk = ? ORDER BY cell_id",
      [mission!.id],
    );
    expect(assignments.rows).toHaveLength(3);
  });

  test("a second call returns the same ids and leaves N+1 cells", async () => {
    const { db, runtime } = await seedRuntime();
    const parsed = draft();
    const input = {
      project: PROJECT,
      sessionId: SESSION,
      projectPath: PROJECT_PATH,
      draft: parsed,
      agents: AGENTS,
    };

    const first = await createMissionFromDraft(runtime, input);
    const second = await createMissionFromDraft(runtime, input);

    expect(second).toEqual(first);

    const hive = hiveFor(db, PROJECT_PATH);
    const children = await hive.queryCells(PROJECT_PATH, { parent_id: first.epicId });
    expect(children).toHaveLength(3);
    const mission = await getMissionByPk(db, missionPkOf(first.missionId));
    expect(await listCellSpecs(db, mission!.id)).toHaveLength(3);
  });

  test("resumes after a failure while saving the second spec row, without duplicate cells", async () => {
    const { db, runtime } = await seedRuntime();
    const parsed = draft();

    const failingRuntime: SwarmxRuntime = {
      ...runtime,
      workUnit: runtime.workUnit === undefined ? undefined : { ...runtime.workUnit, db: failingSpecInsert(db, "ui") },
    };

    await expect(
      createMissionFromDraft(failingRuntime, {
        project: PROJECT,
        sessionId: SESSION,
        projectPath: PROJECT_PATH,
        draft: parsed,
        agents: AGENTS,
      }),
    ).rejects.toThrow("injected failure");

    // The crash left the epic, cells and mission behind.
    const hive = hiveFor(db, PROJECT_PATH);
    const orphans = await hive.queryCells(PROJECT_PATH, { type: "epic" });
    expect(orphans).toHaveLength(1);

    const created = await createMissionFromDraft(runtime, {
      project: PROJECT,
      sessionId: SESSION,
      projectPath: PROJECT_PATH,
      draft: parsed,
      agents: AGENTS,
    });

    const children = await hive.queryCells(PROJECT_PATH, { parent_id: created.epicId });
    expect(children).toHaveLength(3);
    const mission = await getMissionByPk(db, missionPkOf(created.missionId));
    expect(await listCellSpecs(db, mission!.id)).toHaveLength(3);
    const assignments = await db.query(
      "SELECT cell_id FROM swarmx_legacy_assignments WHERE mission_pk = ?",
      [mission!.id],
    );
    expect(assignments.rows).toHaveLength(3);
  });
});
