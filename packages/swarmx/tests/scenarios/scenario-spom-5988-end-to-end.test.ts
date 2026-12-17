import { expect, test } from "bun:test";
import { listCellSpecs } from "../../src/workunit/specs";
import { createScenario, scenarioInternals, scenarioOutput } from "./driver";

interface StartOutput {
  status: string;
  cells: Array<{ key: string; cell_id: string; agent: string }>;
  mission: { epic_id: string };
  next_actions: Array<{ args: { agent: string; description: string; prompt: string } }>;
}

async function renderedPrompt(scenario: Parameters<typeof scenarioInternals>[0], cellKey: string, cellId: string): Promise<string> {
  const internals = scenarioInternals(scenario);
  const specs = await listCellSpecs(internals.db, await internals.missionPk());
  const spec = specs.find((row) => row.cellId === cellId || row.specKey === cellKey);
  if (spec === undefined) throw new Error(`no rendered prompt for ${cellKey}`);
  return spec.renderedPrompt;
}

test("SPOM-5988 end to end: research approved, dependency unlocks, mission finishes, no cell CLI", async () => {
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
      {
        key: "implement-api",
        title: "Implement API",
        description: "Implement the endpoint",
        files: ["src/api.ts"],
        depends_on: ["research-api"],
        kind: "work",
        agent: "swarm-worker",
      },
    ],
  }));
  expect(created.status).toBe("created");
  const research = created.cells.find((cell) => cell.key === "research-api")!;
  const implement = created.cells.find((cell) => cell.key === "implement-api")!;
  const epic = created.mission.epic_id;

  await scenario.dispatch({
    agent: research.agent,
    description: "Research API",
    prompt: await renderedPrompt(scenario, "research-api", research.cell_id),
  });

  const submitted = scenarioOutput<{ success?: boolean; status?: string }>(
    await scenario.workerSubmit("research-api", {
      files_touched: [],
      summary: "Mapped the API.",
      verification: [{ name: "research", command: "research review", exit_code: 0, output: "API mapped" }],
    }),
  );
  expect(submitted.status).toBe("pending_review");

  await scenario.call("swarm_review", {
    project_key: "/tmp/swarmx-scenario",
    epic_id: epic,
    task_id: research.cell_id,
  });
  const approved = scenarioOutput<Record<string, unknown>>(await scenario.call("swarm_review_feedback", {
    project_key: "/tmp/swarmx-scenario",
    task_id: research.cell_id,
    status: "approved",
    reason: "research accepted",
  }));
  expect(approved).toBeDefined();
  await scenario.call("swarm_reconcile", {});

  // The dependent cell is now dispatchable (its dependency is DONE).
  await scenario.dispatch({
    agent: implement.agent,
    description: "Implement API",
    prompt: await renderedPrompt(scenario, "implement-api", implement.cell_id),
  });

  const finished = scenarioOutput<Record<string, unknown>>(await scenario.call("swarm_finish", {
    reason: "SPOM-5988 delivered",
    abandon: true,
  }));
  expect(finished).toBeDefined();

  const cli = scenario.cliCalls().map((entry) => entry.tool);
  expect(cli.filter((name) => name.startsWith("hive_create"))).toEqual([]);
  expect(cli).not.toContain("hive_cells");
});
