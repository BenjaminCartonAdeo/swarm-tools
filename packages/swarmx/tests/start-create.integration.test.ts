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
import { confirmDraft } from "../src/start/mission-confirm";
import type { MissionToolDeps } from "../src/start/mission-create";
import { LocalToolError, type SwarmxRuntime } from "../src/types";
import { saveDraft } from "../src/workunit/drafts";
import {
  createMission,
  getMissionByPk,
  isCanonicalMissionId,
  MissionIdValidationError,
} from "../src/workunit/mission";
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
    expect(created.missionId).toMatch(/^swarmx-[0-9a-f]{64}$/);
    expect(isCanonicalMissionId(created.missionId)).toBe(true);
    expect(mission!.epic_id).toBe(created.epicId);
    expect(mission!.mode).toBe("dev");
    const budget = JSON.parse(String((mission as unknown as { budget_policy_json: string }).budget_policy_json));
    expect(budget).toEqual({ total: 6, perCellIterations: 2, workerShare: null, version: 1 });
    const meta = JSON.parse(String((mission as unknown as { meta_json: string }).meta_json));
    expect(meta).toMatchObject({ jira_key: "SPOM-5988", per_cell_iterations: 2 });

    const specs = await listCellSpecs(db, mission!.id);
    expect(specs).toHaveLength(4);
    for (const spec of specs) {
      expect(spec.spec.key).toBe(spec.specKey);
      expect(spec.renderedPrompt).toContain(spec.cellId);
      expect(spec.missionPk).toBe(mission!.id);
    }
    const consolidation = specs.find((spec) => spec.specKey === "consolidation");
    expect(consolidation).toMatchObject({
      cellId: `consolidation:${created.missionId}`,
      specKey: "consolidation",
    });
    const consolidationCount = await db.query(
      "SELECT COUNT(cell_id) AS n FROM swarmx_cell_specs WHERE mission_pk = ? AND spec_key = 'consolidation'",
      [mission!.id],
    );
    expect(Number((consolidationCount.rows[0] as { n: number }).n)).toBe(1);

    const assignments = await db.query(
      "SELECT cell_id, agent FROM swarmx_legacy_assignments WHERE mission_pk = ? ORDER BY cell_id",
      [mission!.id],
    );
    expect(assignments.rows).toHaveLength(3);
  });

  test("mission creation rejects a raw non-canonical id while the start path is canonical", async () => {
    const { db, runtime } = await seedRuntime();
    const rawUuid = "123e4567-e89b-42d3-a456-426614174000";
    await expect(
      createMission(db, {
        project: PROJECT,
        sessionId: SESSION,
        missionId: rawUuid,
        mode: "dev",
        budgetPolicy: { total: 6, perCellIterations: 2, workerShare: null, version: 1 },
      }),
    ).rejects.toBeInstanceOf(MissionIdValidationError);

    const created = await createMissionFromDraft(runtime, {
      project: PROJECT,
      sessionId: SESSION,
      projectPath: PROJECT_PATH,
      draft: draft(),
      agents: AGENTS,
    });
    expect(isCanonicalMissionId(created.missionId)).toBe(true);
    expect(created.missionId.startsWith("swarmx-")).toBe(true);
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
    expect(await listCellSpecs(db, mission!.id)).toHaveLength(4);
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
    expect(await listCellSpecs(db, mission!.id)).toHaveLength(4);
    const assignments = await db.query(
      "SELECT cell_id FROM swarmx_legacy_assignments WHERE mission_pk = ?",
      [mission!.id],
    );
    expect(assignments.rows).toHaveLength(3);
  });
});

describe("confirmDraft mission conflict guard", () => {
  // The roster is empty in this rig, so the confirm path resolves the two
  // agent-less cells through explicit decisions.
  const DECISIONS = {
    ui: { agent: "worker-ui", reason: "ui work" },
    docs: { agent: "worker-docs", reason: "docs work" },
  } as const;

  function deps(db: DatabaseAdapter, runtime: SwarmxRuntime): MissionToolDeps {
    return { runtime, db, project: PROJECT, sessionId: SESSION, projectPath: PROJECT_PATH, referenceMode: true };
  }

  async function draftHashOf(db: DatabaseAdapter, parsed: MissionDraft): Promise<string> {
    const hash = missionDraftHash(parsed);
    await saveDraft(db, { project: PROJECT, sessionId: SESSION, hash, draft: parsed, createdAt: 1 });
    return hash;
  }

  async function openMissions(db: DatabaseAdapter) {
    const result = await db.query<{ mission_id: string; epic_id: string | null }>(
      "SELECT mission_id, epic_id FROM swarmx_missions WHERE project = ? AND session_id = ? AND state IN ('OPEN', 'CLOSING')",
      [PROJECT, SESSION],
    );
    return result.rows;
  }

  test("starting a second mission while one is open is refused", async () => {
    const { db, runtime } = await seedRuntime();
    const first = await createMissionFromDraft(runtime, {
      project: PROJECT,
      sessionId: SESSION,
      projectPath: PROJECT_PATH,
      draft: draft(),
      agents: AGENTS,
    });
    const secondHash = await draftHashOf(db, draft({ task: "A different plan" }));

    const failure = await confirmDraft(deps(db, runtime), { confirm: secondHash, decisions: DECISIONS }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(LocalToolError);
    const conflict = failure as LocalToolError;
    expect(conflict.code).toBe("conflict");
    expect(conflict.message).toContain(first.missionId);
    expect(conflict.message).toContain("swarm_finish");
    expect(await openMissions(db)).toHaveLength(1);
  });

  test("a live mission with an epic but no work is released too", async () => {
    const { db, runtime } = await seedRuntime();
    // A migrated legacy mission keeps its epic id; without this release it blocks
    // every fresh run until the coordinator finishes it by hand.
    const migrated = await runtime.workUnit!.commands.setBudget(
      { kind: "coordinator", sessionId: SESSION },
      {
        project: PROJECT,
        sessionId: SESSION,
        mode: "dev",
        budgetPolicy: { total: 12, perCellIterations: 2, workerShare: null, version: 1 },
      },
    );
    await db.query("UPDATE swarmx_missions SET epic_id = ? WHERE id = ?", ["cell-legacy-epic", migrated.id]);
    const hash = await draftHashOf(db, draft());

    const output = await confirmDraft(deps(db, runtime), { confirm: hash, decisions: DECISIONS });

    expect(output?.status).toBe("created");
    const after = await db.query<{ state: string }>("SELECT state FROM swarmx_missions WHERE id = ?", [migrated.id]);
    expect(after.rows[0]?.state).toBe("CANCELLED");
    expect(await openMissions(db)).toHaveLength(1);
  });

  test("an empty budget shell is released instead of blocking the mission", async () => {
    const { db, runtime } = await seedRuntime();
    const shell = await runtime.workUnit!.commands.setBudget(
      { kind: "coordinator", sessionId: SESSION },
      {
        project: PROJECT,
        sessionId: SESSION,
        mode: "dev",
        budgetPolicy: {
          total: 12,
          perCellIterations: 2,
          workerShare: { agent: "swarm-worker", maxFraction: 0.5 },
          version: 1,
        },
      },
    );
    const hash = await draftHashOf(db, draft());

    const output = await confirmDraft(deps(db, runtime), { confirm: hash, decisions: DECISIONS });

    expect(output?.status).toBe("created");
    const shellAfter = await db.query<{ state: string }>(
      "SELECT state FROM swarmx_missions WHERE id = ?",
      [shell.id],
    );
    expect(shellAfter.rows[0]?.state).toBe("CANCELLED");
    expect(await openMissions(db)).toHaveLength(1);
  });

  test("confirming the same draft again stays idempotent", async () => {
    const { db, runtime } = await seedRuntime();
    const parsed = draft();
    const first = await createMissionFromDraft(runtime, {
      project: PROJECT,
      sessionId: SESSION,
      projectPath: PROJECT_PATH,
      draft: parsed,
      agents: AGENTS,
    });
    const hash = await draftHashOf(db, parsed);

    const confirmed = await confirmDraft(deps(db, runtime), { confirm: hash, decisions: DECISIONS });

    expect(confirmed?.status).toBe("created");
    expect(confirmed?.mission?.mission_id).toBe(first.missionId);
    expect(await openMissions(db)).toHaveLength(1);
  });

  test("after abandoning a mission a different draft starts and leaves one open row", async () => {
    const { db, runtime } = await seedRuntime();
    const first = await createMissionFromDraft(runtime, {
      project: PROJECT,
      sessionId: SESSION,
      projectPath: PROJECT_PATH,
      draft: draft(),
      agents: AGENTS,
    });
    await db.query("UPDATE swarmx_missions SET state = 'ABANDONED' WHERE id = ?", [
      `mission:${PROJECT}:${SESSION}:${first.missionId}`,
    ]);
    const secondHash = await draftHashOf(db, draft({ task: "A different plan" }));

    const confirmed = await confirmDraft(deps(db, runtime), { confirm: secondHash, decisions: DECISIONS });

    expect(confirmed?.status).toBe("created");
    expect(confirmed?.mission?.epic_id).not.toBe(first.epicId);
    const open = await openMissions(db);
    expect(open).toHaveLength(1);
    expect(open[0]?.epic_id).toBe(confirmed?.mission?.epic_id ?? "");
  });
});
