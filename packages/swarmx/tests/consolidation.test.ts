import { describe, expect, test } from "bun:test";
import { createLibSQLAdapter } from "swarm-mail";
import { ensureWorkUnitSchema } from "../src/workunit/schema";
import { loadCellSpec, saveCellSpec, type CellSpecRow } from "../src/workunit/specs";
import {
  consolidationCellSpecInput,
  consolidationSpecCellId,
  ensureHiveCell,
  frozenConsolidationSpec,
  promptForCell,
  resolveConsolidationAgent,
} from "../src/tools/consolidation";
import { cellMarker } from "../src/roster";
import type { SwarmxRuntime } from "../src/types";

function frozenRow(overrides: Partial<CellSpecRow> = {}): CellSpecRow {
  return {
    cellId: "consolidation:m1",
    missionPk: "m1",
    specKey: "consolidation",
    spec: {
      key: "consolidation",
      title: "T",
      description: "D",
      files: ["src/a.ts"],
      depends_on: [],
      agent: "swarm/swarm-worker",
      kind: "work",
    },
    renderedPrompt: "p",
    protocolMode: "native",
    agentCanonique: null,
    capabilities: null,
    waived: [],
    createdAt: 1,
    ...overrides,
  };
}

describe("consolidation spec", () => {
  test("the consolidation cell spec is persisted and reloadable", async () => {
    const db = await createLibSQLAdapter({ url: ":memory:" });
    try {
      await ensureWorkUnitSchema(db);
      const row = consolidationCellSpecInput({
        cellID: "cell-cons", missionPk: "mission-1", title: "t", description: "d",
        files: [], agent: "swarm/swarm-worker", prompt: "p", protocolMode: "native", createdAt: 1,
      });
      await saveCellSpec(db, row);
      const loaded = await loadCellSpec(db, "cell-cons");
      expect(loaded).toMatchObject({ cellId: "cell-cons", specKey: "consolidation", renderedPrompt: "p" });
      expect(loaded?.spec.depends_on).toEqual([]);
    } finally {
      await db.close?.();
    }
  });

  test("the stable frozen consolidation spec id is consolidation:<mission_id>", () => {
    expect(consolidationSpecCellId("swarmx-abc")).toBe("consolidation:swarmx-abc");
  });
});

describe("frozenConsolidationSpec", () => {
  test("derives the default title, description and deduplicated files", () => {
    const spec = frozenConsolidationSpec(
      { epicID: "epic-1", files: [" src/a.ts ", "src/a.ts", ""] },
      [{ id: "c1", status: "DONE", title: "One" }],
      null,
    );
    expect(spec.title).toBe("Consolidate epic-1");
    expect(spec.files).toEqual(["src/a.ts"]);
    expect(spec.description).toContain("c1: One (DONE)");
  });

  test("prefers a frozen spec when present", () => {
    const spec = frozenConsolidationSpec(
      { epicID: "epic-1", files: ["other.ts"] },
      [],
      frozenRow(),
    );
    expect(spec).toEqual({ title: "T", description: "D", files: ["src/a.ts"] });
  });
});

describe("promptForCell", () => {
  test("rewrites the frozen cell marker to the materialized cell id", () => {
    const frozenCellID = "consolidation:m1";
    const prompt = `Header\n${cellMarker(frozenCellID, "epic-1")}\nBody`;
    const result = promptForCell(
      frozenRow({ renderedPrompt: prompt }),
      frozenCellID,
      "cell-new",
      "epic-1",
    );
    expect(result).toContain(cellMarker("cell-new", "epic-1"));
    expect(result).not.toContain(cellMarker(frozenCellID, "epic-1"));
  });

  test("falls back to replacing the frozen cell id when no marker is present", () => {
    const result = promptForCell(
      frozenRow({ renderedPrompt: "Work on consolidation:m1 now" }),
      "consolidation:m1",
      "cell-new",
      "epic-1",
    );
    expect(result).toBe("Work on cell-new now");
  });

  test("re-renders the prompt when neither marker nor cell id is present", () => {
    const result = promptForCell(
      frozenRow({ renderedPrompt: "plain prompt" }),
      "consolidation:m1",
      "cell-new",
      "epic-1",
    );
    expect(result).toContain(cellMarker("cell-new", "epic-1"));
    expect(result).toContain("T");
    expect(result).toContain("src/a.ts");
  });
});

describe("resolveConsolidationAgent", () => {
  test("maps a refused frozen spec back to native", async () => {
    const choice = await resolveConsolidationAgent(
      {} as SwarmxRuntime,
      "swarm_finish",
      frozenRow({ protocolMode: "refused" }),
    );
    expect(choice.protocolMode).toBe("native");
    expect(choice.agent).toBe("swarm/swarm-worker");
  });

  test("defaults to native when no roster reader is wired", async () => {
    const choice = await resolveConsolidationAgent({} as SwarmxRuntime, "swarm_finish", null);
    expect(choice).toEqual({
      agent: "swarm-worker",
      protocolMode: "native",
      capabilities: null,
    });
  });

  test("refuses when the roster cannot resolve the worker agent", async () => {
    const runtime = {
      listAgents: async () => ({
        data: [{ id: "java-pro", name: "java-pro", mode: "subagent", hidden: false }],
      }),
    } as unknown as SwarmxRuntime;
    await expect(
      resolveConsolidationAgent(runtime, "swarm_finish", null),
    ).rejects.toMatchObject({
      code: "runtime_unavailable",
      message: expect.stringContaining("cannot receive the consolidation cell"),
    });
  });
});

describe("ensureHiveCell", () => {
  test("falls back to hive_create when no project path is wired", async () => {
    const db = await createLibSQLAdapter({ url: ":memory:" });
    try {
      const calls: string[] = [];
      const runtime = {
        runTool: async (name: string) => {
          calls.push(name);
          return { id: "cell-created" };
        },
      } as unknown as SwarmxRuntime;
      const cellID = await ensureHiveCell(
        runtime,
        { sessionID: "s1", epicID: "epic-1", missionID: "m1", tool: "swarm_finish", db },
        {},
        "Consolidate epic-1",
        "desc",
      );
      expect(cellID).toBe("cell-created");
      expect(calls).toEqual(["hive_create"]);
    } finally {
      await db.close?.();
    }
  });

  test("fails clearly when hive_create returns no cell id", async () => {
    const db = await createLibSQLAdapter({ url: ":memory:" });
    try {
      const runtime = { runTool: async () => ({}) } as unknown as SwarmxRuntime;
      await expect(
        ensureHiveCell(
          runtime,
          { sessionID: "s1", epicID: "epic-1", missionID: "m1", tool: "swarm_finish", db },
          {},
          "Consolidate epic-1",
          "desc",
        ),
      ).rejects.toMatchObject({
        code: "runtime_unavailable",
        message: expect.stringContaining("hive_create returned no consolidation cell id"),
      });
    } finally {
      await db.close?.();
    }
  });
});
