import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";

import type { CellSpec } from "../src/start/types";
import { deleteDraft, loadDraft, saveDraft } from "../src/workunit/drafts";
import { ensureWorkUnitSchema } from "../src/workunit/schema";
import { listCellSpecs, loadCellSpec, saveCellSpec, setWaiver } from "../src/workunit/specs";
import { getMissionByPk } from "../src/workunit/store";

const FROZEN_DDL = join(import.meta.dir, "fixtures", "schema-before-refonte.sql");

function field(row: unknown, name: string): unknown {
  return typeof row === "object" && row !== null ? Reflect.get(row, name) : undefined;
}

async function tableNames(db: DatabaseAdapter): Promise<string[]> {
  const result = await db.query("SELECT name FROM sqlite_master WHERE type = 'table'");
  return result.rows.map((row) => String(field(row, "name")));
}

async function columnNames(db: DatabaseAdapter, table: string): Promise<string[]> {
  const result = await db.query(`PRAGMA table_info(${table})`);
  return result.rows.map((row) => String(field(row, "name")));
}

/** Applies the frozen pre-refonte DDL: one statement per `;`-terminated line group. */
async function applyFrozenSchema(db: DatabaseAdapter): Promise<void> {
  const raw = await readFile(FROZEN_DDL, "utf8");
  const body = raw
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  for (const statement of body.split(";\n")) {
    const sql = statement.trim().replace(/;$/, "");
    if (sql.length > 0) await db.exec(sql);
  }
}

const MISSION_ROW = {
  id: "mission:proj:sess:m1",
  project: "proj",
  session_id: "sess",
  mission_id: "m1",
  epic_id: "epic-1",
  state: "OPEN",
  fence: 0,
  budget_limit: 10,
  mode: "dev",
  budget_policy_json: '{"version":1,"total":10,"perCellIterations":2,"maxIterations":2}',
  created_at: 100,
  updated_at: 100,
};

describe("additive schema upgrade", () => {
  test("a fresh database has the cell spec and draft tables and missions.meta_json", async () => {
    const db = await createLibSQLAdapter({ url: ":memory:" });
    try {
      await ensureWorkUnitSchema(db);
      const tables = await tableNames(db);
      expect(tables).toContain("swarmx_cell_specs");
      expect(tables).toContain("swarmx_mission_drafts");
      expect(await columnNames(db, "swarmx_missions")).toContain("meta_json");
    } finally {
      await db.close?.();
    }
  });

  test("a pre-refonte database upgrades additively, twice, and keeps its mission rows", async () => {
    const db = await createLibSQLAdapter({ url: ":memory:" });
    try {
      await applyFrozenSchema(db);
      expect(await tableNames(db)).not.toContain("swarmx_cell_specs");
      expect(await columnNames(db, "swarmx_missions")).not.toContain("meta_json");

      await db.query(
        `INSERT INTO swarmx_missions
          (id, project, session_id, mission_id, epic_id, state, fence, budget_limit, mode,
           budget_policy_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          MISSION_ROW.id,
          MISSION_ROW.project,
          MISSION_ROW.session_id,
          MISSION_ROW.mission_id,
          MISSION_ROW.epic_id,
          MISSION_ROW.state,
          MISSION_ROW.fence,
          MISSION_ROW.budget_limit,
          MISSION_ROW.mode,
          MISSION_ROW.budget_policy_json,
          MISSION_ROW.created_at,
          MISSION_ROW.updated_at,
        ],
      );

      await ensureWorkUnitSchema(db);
      await ensureWorkUnitSchema(db);

      expect(await tableNames(db)).toContain("swarmx_cell_specs");
      expect(await tableNames(db)).toContain("swarmx_mission_drafts");
      expect(await columnNames(db, "swarmx_missions")).toContain("meta_json");

      const mission = await getMissionByPk(db, MISSION_ROW.id);
      expect(mission).not.toBeNull();
      expect(mission?.id).toBe(MISSION_ROW.id);
      expect(mission?.mode).toBe("dev");
      expect(mission?.epic_id).toBe("epic-1");
      expect(mission?.created_at).toBe(100);
    } finally {
      await db.close?.();
    }
  });
});

const SPEC: CellSpec = {
  key: "api",
  title: "Build the API",
  description: "Implement the mission endpoints",
  files: ["src/api.ts"],
  depends_on: [],
  tier: "medium",
  kind: "work",
  complexity: 2,
  acceptance: {
    tests: true,
    files: ["src/api.ts"],
    run: [{ command: "bun test src/api.test.ts", expect: "pass" }],
    criteria: "endpoints return 200",
  },
  verification: "rerun",
};

describe("cell spec storage", () => {
  let db: DatabaseAdapter;

  beforeAll(async () => {
    db = await createLibSQLAdapter({ url: ":memory:" });
    await ensureWorkUnitSchema(db);
  });

  afterAll(async () => {
    await db.close?.();
  });

  test("a spec round-trips with its rendered prompt and acceptance", async () => {
    await saveCellSpec(db, {
      cellId: "cell-1",
      missionPk: "mission-1",
      specKey: "api",
      spec: SPEC,
      renderedPrompt: "do the thing",
      waived: [],
      createdAt: 1,
    });

    const loaded = await loadCellSpec(db, "cell-1");
    expect(loaded).not.toBeNull();
    expect(loaded?.cellId).toBe("cell-1");
    expect(loaded?.missionPk).toBe("mission-1");
    expect(loaded?.specKey).toBe("api");
    expect(loaded?.spec).toEqual(SPEC);
    expect(loaded?.renderedPrompt).toBe("do the thing");
    expect(loaded?.waived).toEqual([]);
    expect(loaded?.createdAt).toBe(1);
  });

  test("saving the same cell again upserts instead of duplicating", async () => {
    await saveCellSpec(db, {
      cellId: "cell-2",
      missionPk: "mission-1",
      specKey: "api",
      spec: SPEC,
      renderedPrompt: "first",
      waived: [],
      createdAt: 2,
    });
    await saveCellSpec(db, {
      cellId: "cell-2",
      missionPk: "mission-1",
      specKey: "api-v2",
      spec: { ...SPEC, title: "Build the API v2" },
      renderedPrompt: "second",
      waived: [],
      createdAt: 2,
    });

    const loaded = await loadCellSpec(db, "cell-2");
    expect(loaded?.specKey).toBe("api-v2");
    expect(loaded?.renderedPrompt).toBe("second");
    expect(loaded?.spec.title).toBe("Build the API v2");

    const specs = await listCellSpecs(db, "mission-1");
    expect(specs.map((row) => row.cellId).sort()).toEqual(["cell-1", "cell-2"]);
    expect(await listCellSpecs(db, "other-mission")).toEqual([]);
  });

  test("loadCellSpec returns null for an unknown cell", async () => {
    expect(await loadCellSpec(db, "missing")).toBeNull();
  });

  test("a waiver can be added and then revoked", async () => {
    const added = await setWaiver(db, { cellId: "cell-1", dependencyId: "cell-dep", reason: "upstream is done", now: 10 });
    expect(added?.waived).toEqual([{ dependencyId: "cell-dep", reason: "upstream is done", at: 10 }]);

    const again = await setWaiver(db, { cellId: "cell-1", dependencyId: "cell-dep", reason: "updated reason", now: 11 });
    expect(again?.waived).toEqual([{ dependencyId: "cell-dep", reason: "updated reason", at: 11 }]);

    const revoked = await setWaiver(db, { cellId: "cell-1", dependencyId: "cell-dep", reason: "", revoke: true, now: 12 });
    expect(revoked?.waived).toEqual([]);
    expect((await loadCellSpec(db, "cell-1"))?.waived).toEqual([]);
  });

  test("setWaiver on an unknown cell returns null", async () => {
    expect(await setWaiver(db, { cellId: "nope", dependencyId: "d", reason: "r", now: 1 })).toBeNull();
  });

  test("a legacy cell spec table without additive columns is upgraded on save", async () => {
    const legacy = await createLibSQLAdapter({ url: ":memory:" });
    try {
      await legacy.exec(
        `CREATE TABLE swarmx_cell_specs (
           cell_id TEXT PRIMARY KEY,
           mission_pk TEXT NOT NULL,
           spec_key TEXT NOT NULL,
           spec_json TEXT NOT NULL,
           rendered_prompt TEXT NOT NULL,
           waived_json TEXT NOT NULL,
           created_at INTEGER NOT NULL
         )`,
      );
      await saveCellSpec(legacy, {
        cellId: "cell-legacy",
        missionPk: "mission-1",
        specKey: "api",
        spec: SPEC,
        renderedPrompt: "legacy prompt",
        protocolMode: "broker",
        agentCanonique: "swarm/swarm-worker",
        waived: [],
        createdAt: 1,
      });
      expect(await columnNames(legacy, "swarmx_cell_specs")).toEqual(
        expect.arrayContaining(["protocol_mode", "agent_canonique", "capabilities_json"]),
      );
      const loaded = await loadCellSpec(legacy, "cell-legacy");
      expect(loaded?.protocolMode).toBe("broker");
      expect(loaded?.agentCanonique).toBe("swarm/swarm-worker");
    } finally {
      await legacy.close?.();
    }
  });

  test("corrupt capabilities JSON fails loudly on load", async () => {
    await db.query(
      `INSERT INTO swarmx_cell_specs
         (cell_id, mission_pk, spec_key, spec_json, rendered_prompt, capabilities_json, waived_json, created_at)
       VALUES (?, 'mission-1', 'api', ?, 'p', 'not-json', '[]', 1)`,
      ["cell-bad-cap-json", JSON.stringify(SPEC)],
    );
    await expect(loadCellSpec(db, "cell-bad-cap-json")).rejects.toThrow(
      /corrupt cell spec capabilities JSON/,
    );
  });

  test("an unknown capabilities closing_path is ignored", async () => {
    const capabilities = JSON.stringify({
      protocol_mode: "native",
      required_worker_tools: [],
      missing_worker_tools: [],
      closing_path: "not-a-closing-path",
    });
    await db.query(
      `INSERT INTO swarmx_cell_specs
         (cell_id, mission_pk, spec_key, spec_json, rendered_prompt, capabilities_json, waived_json, created_at)
       VALUES (?, 'mission-1', 'api', ?, 'p', ?, '[]', 1)`,
      ["cell-bad-closing", JSON.stringify(SPEC), capabilities],
    );
    expect((await loadCellSpec(db, "cell-bad-closing"))?.capabilities).toBeNull();
  });

  test("capabilities round-trip and non-array tool lists are ignored", async () => {
    const capabilities = JSON.stringify({
      protocol_mode: "broker",
      required_worker_tools: "not-an-array",
      missing_worker_tools: ["swarm_complete", 7],
      closing_path: "broker_worker_result",
    });
    await db.query(
      `INSERT INTO swarmx_cell_specs
         (cell_id, mission_pk, spec_key, spec_json, rendered_prompt, capabilities_json, waived_json, created_at)
       VALUES (?, 'mission-1', 'api', ?, 'p', ?, '[]', 1)`,
      ["cell-cap-valid", JSON.stringify(SPEC), capabilities],
    );
    expect((await loadCellSpec(db, "cell-cap-valid"))?.capabilities).toEqual({
      protocol_mode: "broker",
      required_worker_tools: [],
      missing_worker_tools: ["swarm_complete"],
      closing_path: "broker_worker_result",
    });
  });
});

describe("mission draft storage", () => {
  let db: DatabaseAdapter;

  beforeAll(async () => {
    db = await createLibSQLAdapter({ url: ":memory:" });
    await ensureWorkUnitSchema(db);
  });

  afterAll(async () => {
    await db.close?.();
  });

  test("a second draft for the same project and session replaces the first", async () => {
    const first = await saveDraft(db, { project: "proj", sessionId: "sess", hash: "h1", draft: { task: "one" }, createdAt: 1 });
    expect(first.hash).toBe("h1");

    const second = await saveDraft(db, { project: "proj", sessionId: "sess", hash: "h2", draft: { task: "two" }, createdAt: 2 });
    expect(second.hash).toBe("h2");

    const loaded = await loadDraft(db, "proj", "sess");
    expect(loaded?.hash).toBe("h2");
    expect(loaded?.draft).toEqual({ task: "two" });
    expect(loaded?.createdAt).toBe(2);
  });

  test("drafts are scoped per project and session", async () => {
    await saveDraft(db, { project: "other", sessionId: "sess", hash: "h3", draft: { task: "other" }, createdAt: 3 });
    expect((await loadDraft(db, "proj", "sess"))?.hash).toBe("h2");
    expect((await loadDraft(db, "other", "sess"))?.hash).toBe("h3");
    expect(await loadDraft(db, "proj", "absent")).toBeNull();
  });

  test("deleteDraft removes the draft", async () => {
    expect(await deleteDraft(db, "proj", "sess")).toBe(true);
    expect(await loadDraft(db, "proj", "sess")).toBeNull();
    expect(await deleteDraft(db, "proj", "sess")).toBe(false);
  });
});
