import { describe, expect, test } from "bun:test";

import { consolidationRefusalAction } from "../src/tools/budget";

type RefusalConsolidation = Parameters<typeof consolidationRefusalAction>[1];

const READY_CONSOLIDATION = {
  status: "ready",
  cellID: "cell-cons",
  epicID: "epic-1",
} as RefusalConsolidation;

describe("consolidation refusal action", () => {
  test("names the remaining cells and the abandon escape hatch", () => {
    const action = consolidationRefusalAction(
      {
        outcome: "CREATE_CONSOLIDATION",
        delivered: true,
        deliveredWork: true,
        epicID: "epic-1",
        workCellCount: 3,
        completedCount: 2,
        remainingCellIDs: ["cell-b"],
      },
      READY_CONSOLIDATION,
    );
    expect(action).toContain("Either complete the remaining cells (cell-b)");
    expect(action).toContain("Repair the consolidation dispatch first");
    expect(action).toContain('swarm_finish({ abandon: true, reason_code: "blocked"');
  });

  test("reports when all work cells are complete", () => {
    const action = consolidationRefusalAction(
      {
        outcome: "CREATE_CONSOLIDATION",
        delivered: true,
        deliveredWork: true,
        epicID: "epic-1",
        workCellCount: 2,
        completedCount: 2,
        remainingCellIDs: [],
      },
      undefined,
    );
    expect(action).toContain("All 2 work cells are complete");
    expect(action).toContain("close the mission as unsuccessful");
  });
});
