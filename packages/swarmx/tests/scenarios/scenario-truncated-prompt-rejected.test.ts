import { expect, test } from "bun:test";
import { cellPrompt, createScenario, scenarioOutput } from "./driver";

interface StartOutput {
  status: string;
  cells: Array<{ key: string; cell_id: string; agent: string }>;
  mission: { epic_id: string };
}

test("a placeholder prompt is rejected with prompt_mismatch, then the verbatim prompt succeeds", async () => {
  const scenario = await createScenario({});
  const created = scenarioOutput<StartOutput>(await scenario.call("swarm_start_mission", {
    raw_args: "--auto",
    task: "SPOM-5988",
    cells: [
      {
        key: "research-api",
        title: "Research API",
        description: "Map the API",
        files: [],
        kind: "research",
        agent: "swarm-researcher",
      },
    ],
  }));
  const cell = created.cells[0]!;
  const marker = `<!-- swarmx:cell=${cell.cell_id}; epic=${created.mission.epic_id} -->`;

  let reason: string | undefined;
  try {
    await scenario.dispatch({ agent: cell.agent, description: "Research API", prompt: marker });
  } catch (error) {
    reason = (error as { reason?: string }).reason;
  }
  expect(reason).toBe("prompt_mismatch");

  const verbatim = await cellPrompt(scenario, cell.cell_id);
  await expect(
    scenario.dispatch({ agent: cell.agent, description: "Research API", prompt: verbatim }),
  ).resolves.toBeDefined();
});
