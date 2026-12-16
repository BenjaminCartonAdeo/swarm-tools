import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createInMemorySwarmMailLibSQL } from "swarm-mail";

import { runSubtaskPrompt } from "../src/tools/prompt";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/workunit/ports";
import { saveCellSpec } from "../src/workunit/specs";
import type { SwarmxRuntime } from "../src/types";
import type { CellSpec } from "../src/start/types";

type InMemorySwarmMail = Awaited<ReturnType<typeof createInMemorySwarmMailLibSQL>>;

let swarmMail: InMemorySwarmMail;
let workUnit: WorkUnitRuntime;

const CELL_ID = "cell-frozen";
const EPIC_ID = "epic-frozen";
const PROMPT = `<!-- swarmx:cell=${CELL_ID}; epic=${EPIC_ID} -->\n# Frozen prompt\n\nDo not re-render.`;
const SPEC: CellSpec = {
  key: "frozen",
  title: "Frozen",
  description: "Frozen description",
  files: ["src/frozen.ts"],
  depends_on: [],
  kind: "work",
  agent: "worker-api",
};

beforeAll(async () => {
  swarmMail = await createInMemorySwarmMailLibSQL("prompt-readonly");
  const db = await swarmMail.getDatabase();
  workUnit = await setupWorkUnitRuntime(db);
  await saveCellSpec(db, {
    cellId: CELL_ID,
    missionPk: "mission-1",
    specKey: SPEC.key,
    spec: SPEC,
    renderedPrompt: PROMPT,
    waived: [],
    createdAt: 1,
  });
});

afterAll(async () => {
  await swarmMail.close();
});

function runtime(): SwarmxRuntime {
  return {
    runTool: async () => undefined,
    workUnit,
    projectID: "project-1",
  };
}

const CONTEXT = { sessionID: "ses-prompt", agent: "swarm-coordinator", messageID: "msg", id: "call" };

describe("swarm_subtask_prompt frozen prompt retrieval", () => {
  test("returns the stored rendered prompt when only bead_id and epic_id are given", async () => {
    const result = await runSubtaskPrompt(runtime(), { bead_id: CELL_ID, epic_id: EPIC_ID }, CONTEXT);
    expect(result.output).toEqual({
      agent: "worker-api",
      bead_id: CELL_ID,
      epic_id: EPIC_ID,
      prompt: PROMPT,
    });
  });

  test("refuses an unknown cell with a clear not_found error", async () => {
    await expect(
      runSubtaskPrompt(runtime(), { bead_id: "cell-missing", epic_id: EPIC_ID }, CONTEXT),
    ).rejects.toThrow(/no frozen prompt is stored for cell cell-missing/);
  });

  test("fails with runtime_unavailable when mission storage is not wired", async () => {
    const bare: SwarmxRuntime = { runTool: async () => undefined };
    await expect(
      runSubtaskPrompt(bare, { bead_id: CELL_ID, epic_id: EPIC_ID }, CONTEXT),
    ).rejects.toThrow(/mission storage is not wired/);
  });
});
