import { expect, test } from "bun:test";
import { createScenario, scenarioOutput } from "./driver";

const CELLS = [
  {
    key: "audit-api",
    title: "Audit API",
    description: "Audit the API",
    files: [],
    kind: "audit",
    agent: "swarm-worker",
  },
];

interface StartOutput {
  status: string;
  hash: string;
  next_actions: Array<{ args: { agent: string; description: string; prompt: string } }>;
}

test("default flow is draft, confirm, dispatch (3 calls)", async () => {
  const scenario = await createScenario({});
  const draft = scenarioOutput<StartOutput>(await scenario.call("swarm_start_mission", {
    raw_args: "",
    task: "SPOM-5988",
    cells: CELLS,
  }));
  expect(draft.status).toBe("needs_confirmation");
  const created = scenarioOutput<StartOutput>(await scenario.call("swarm_start_mission", {
    raw_args: "",
    task: "SPOM-5988",
    cells: CELLS,
    confirm: draft.hash,
  }));
  expect(created.status).toBe("created");
  const action = created.next_actions[0]!.args;
  await scenario.dispatch(action);
  expect(scenario.toolCallsBeforeFirstDispatch()).toBe(3);
});

test("--auto is 2 calls before the first dispatch", async () => {
  const scenario = await createScenario({});
  const created = scenarioOutput<StartOutput>(await scenario.call("swarm_start_mission", {
    raw_args: "--auto",
    task: "SPOM-5988",
    cells: CELLS,
  }));
  expect(created.status).toBe("created");
  await scenario.dispatch(created.next_actions[0]!.args);
  expect(scenario.toolCallsBeforeFirstDispatch()).toBe(2);
});
