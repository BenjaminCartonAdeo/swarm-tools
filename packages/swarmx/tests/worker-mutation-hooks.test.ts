/**
 * Worker mutation capability: only SUBMITTED/IN_REVIEW units keep the completion
 * pending; CHANGES_REQUESTED, CANCELLED and FAILED release the worker to mutate again.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";

import { setupWorkUnitRuntime } from "../src/index";
import { isPendingCompletionState, workerMutationDenial } from "../src/hooks/worker-mutation";
import type { SwarmxRuntime } from "../src/types";
import { createMission } from "../src/workunit/mission";

const PROJECT = "proj-worker-mutation";
const AGENT = "swarm/swarm-worker";
const PARENT_SESSION = "ses-coordinator";
const WORKER_SESSION = "ses-worker";
const TOKEN = "token-1";
const CELL = "cell-1";

const opened: DatabaseAdapter[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.close?.();
});

async function denialForState(state: string): Promise<string | undefined> {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  opened.push(db);
  const native = await setupWorkUnitRuntime(db, {
    projectID: PROJECT,
    host: { hostInstanceId: "wm-hooks", hostname: "test-host", pid: 1 },
  });
  const mission = await createMission(db, {
    project: PROJECT,
    sessionId: PARENT_SESSION,
    missionId: "m1",
    allowNonCanonicalId: true,
    epicId: "epic-1",
    mode: "dev",
    budgetPolicy: { total: 10, perCellIterations: 3, workerShare: null, version: 1 },
  });
  await db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence,
        dispatch_token, worker_session, worker_agent, budget_charge, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, 1, ?, ?, ?, 1, 0, 0)`,
    [
      "unit-1",
      PROJECT,
      mission.id,
      "call-1",
      CELL,
      "idem-1",
      state,
      TOKEN,
      WORKER_SESSION,
      AGENT,
    ],
  );
  const runtime = {
    projectID: PROJECT,
    listAgents: async () => [{ id: AGENT, mode: "subagent" }],
    workUnit: native,
    resolveWorkerParentSession: async () => PARENT_SESSION,
    resolveWorkerCell: async () => ({ dispatchToken: TOKEN, cellID: CELL }),
  } as unknown as SwarmxRuntime;
  return workerMutationDenial(runtime, WORKER_SESSION, AGENT);
}

describe("isPendingCompletionState", () => {
  test("SUBMITTED and IN_REVIEW are pending completion states", () => {
    expect(isPendingCompletionState({ state: "SUBMITTED" })).toBe(true);
    expect(isPendingCompletionState({ state: "IN_REVIEW" })).toBe(true);
  });

  test("CHANGES_REQUESTED, CANCELLED and FAILED are not pending", () => {
    for (const state of ["CHANGES_REQUESTED", "CANCELLED", "FAILED"]) {
      expect(isPendingCompletionState({ state })).toBe(false);
    }
  });
});

describe("workerMutationDenial pending completion", () => {
  test("SUBMITTED and IN_REVIEW deny mutation with pending_completion", async () => {
    expect(await denialForState("SUBMITTED")).toBe("pending_completion");
    expect(await denialForState("IN_REVIEW")).toBe("pending_completion");
  });

  for (const state of ["CHANGES_REQUESTED", "CANCELLED", "FAILED"]) {
    test(`${state} releases pending completion`, async () => {
      expect(await denialForState(state)).toBeUndefined();
    });
  }
});
