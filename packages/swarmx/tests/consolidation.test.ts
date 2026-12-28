import { describe, expect, test } from "bun:test";
import { createLibSQLAdapter } from "swarm-mail";
import { ensureWorkUnitSchema } from "../src/workunit/schema";
import { loadCellSpec, saveCellSpec } from "../src/workunit/specs";
import { consolidationCellSpecInput, consolidationSpecCellId } from "../src/tools/consolidation";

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
