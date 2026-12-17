import { expect, test } from "bun:test";
import { cellPrompt, createScenario, scenarioInternals, scenarioOutput } from "./driver";
import { listUnits } from "../../src/workunit/mission";

interface StartOutput {
  status: string;
  cells: Array<{ key: string; cell_id: string; agent: string }>;
  mission: { epic_id: string };
}

test("a valid submission stays in review, is approved, and needs no cancellation", async () => {
  const scenario = await createScenario({});
  const created = scenarioOutput<StartOutput>(await scenario.call("swarm_start_mission", {
    raw_args: "--auto",
    task: "SPOM-5988",
    cells: [
      { key: "research-api", title: "Research API", description: "Map", files: [], kind: "research", agent: "swarm-researcher" },
    ],
  }));
  const cell = created.cells[0]!;

  await scenario.dispatch({ agent: cell.agent, description: "Research API", prompt: await cellPrompt(scenario, cell.cell_id) });
  await scenario.workerSubmit("research-api", {
    files_touched: [],
    summary: "Mapped.",
    verification: [{ name: "research", command: "research review", exit_code: 0, output: "API mapped" }],
  });

  const status = scenarioOutput<{ missions: Array<{ cells: Array<{ cell_id: string; derived_status: string; unit_state?: string }> }> }>(
    await scenario.call("swarm_mission_status", {}),
  );
  const view = status.missions[0]!.cells.find((candidate) => candidate.cell_id === cell.cell_id)!;
  // Submitted, not yet opened for review: the ledger state is SUBMITTED while the
  // user-visible status is already "in_review" (D5: never "running" with empty files).
  expect(view.unit_state).toBe("SUBMITTED");
  expect(view.derived_status).toBe("in_review");

  const internals = scenarioInternals(scenario);
  const unit = (await listUnits(internals.db, await internals.missionPk())).find((candidate) => candidate.cell_id === cell.cell_id)!;
  expect(JSON.parse(String(unit.evidence_json)).filesTouched).toEqual([]);

  await scenario.call("swarm_review", {
    project_key: "/tmp/swarmx-scenario",
    epic_id: created.mission.epic_id,
    task_id: cell.cell_id,
  });
  const approved = scenarioOutput<{ status?: string; unit_state?: string }>(
    await scenario.call("swarm_review_feedback", {
      project_key: "/tmp/swarmx-scenario",
      task_id: cell.cell_id,
      status: "approved",
      reason: "research accepted",
    }),
  );
  expect(approved.unit_state).toBe("DONE");
});
