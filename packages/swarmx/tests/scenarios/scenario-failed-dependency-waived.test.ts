import { expect, test } from "bun:test";
import { cellPrompt, createScenario, scenarioInternals, scenarioOutput } from "./driver";

interface StartOutput {
  status: string;
  cells: Array<{ key: string; cell_id: string; agent: string }>;
  mission: { epic_id: string };
}

function reasonOf(error: unknown): string | undefined {
  return (error as { reason?: string }).reason;
}

test("a failed dependency refuses the dependent until it is waived", async () => {
  const scenario = await createScenario({});
  const created = scenarioOutput<StartOutput>(await scenario.call("swarm_start_mission", {
    raw_args: "--auto",
    task: "SPOM-5988",
    cells: [
      { key: "research-api", title: "Research API", description: "Map", files: [], kind: "research", agent: "swarm-researcher" },
      {
        key: "implement-api",
        title: "Implement API",
        description: "Wire",
        files: ["src/api.ts"],
        depends_on: ["research-api"],
        kind: "work",
        agent: "swarm-worker",
      },
    ],
  }));
  const research = created.cells.find((cell) => cell.key === "research-api")!;
  const implement = created.cells.find((cell) => cell.key === "implement-api")!;

  await scenario.dispatch({ agent: research.agent, description: "Research API", prompt: await cellPrompt(scenario, research.cell_id) });
  await scenario.workerSubmit("research-api", { files_touched: [], summary: "Mapped." });
  await scenarioInternals(scenario).db.query(
    "UPDATE swarmx_work_units SET state = 'FAILED' WHERE cell_id = ?",
    [research.cell_id],
  );

  let reason: string | undefined;
  try {
    await scenario.dispatch({ agent: implement.agent, description: "Implement API", prompt: await cellPrompt(scenario, implement.cell_id) });
  } catch (error) {
    reason = reasonOf(error);
  }
  expect(reason).toBe("dependency_not_done");

  await scenario.call("swarm_waive_dependency", {
    cell_id: implement.cell_id,
    dependency_id: "research-api",
    reason: "the API contract is already frozen",
  });

  await expect(
    scenario.dispatch({ agent: implement.agent, description: "Implement API", prompt: await cellPrompt(scenario, implement.cell_id) }),
  ).resolves.toBeDefined();
});
