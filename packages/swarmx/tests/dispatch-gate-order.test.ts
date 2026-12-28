/**
 * Task 5 — the dispatch gate's refusal precedence is the contract.
 *
 * Each row pins one overlap between two steps (so an accidental reorder shows
 * up as a different `reason`), plus one row per retry-replay identity field.
 * The retry rows would all collapse into one if only `idem_key` were asserted.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";

import { gateBefore, type DispatchBeforeEvent } from "../src/dispatch";
import { createMissionStateStore, type MissionStorageLike, type LegacyMissionStateStore } from "../src/state";
import { DispatchGateError, dispatchAgentList } from "../src/types";
import { createFakeContext } from "./helpers";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/workunit/ports";
import { assignCell, createMission } from "../src/workunit/mission";
import { saveCellSpec } from "../src/workunit/specs";
import { acquireWorkUnitLock, CLEANUP_LOCK_STALE_MS, cleanupLockName } from "../src/workunit/locks";
import { cellMarker } from "../src/start/prompt";

const PROJECT = "proj";
const SESSION = "ses-1";
const COORDINATOR = "swarm/swarm-coordinator";
const WORKER = "swarm/swarm-worker";
const EPIC = "epic-9";
const BASE = "Implement the subtask.";
const MISSION_ID = "m";

const AGENTS = [
  { id: COORDINATOR, name: "swarm-coordinator", mode: "primary" as const, hidden: false, permissions: [] },
  { id: "build", name: "build", mode: "primary" as const, hidden: false, permissions: [] },
  { id: WORKER, name: "swarm-worker", mode: "subagent" as const, hidden: false, permissions: [] },
];

const BUDGET = { total: 10, perCellIterations: 3, workerShare: null, version: 1 as const };

const OK = "cell-ok";
const DEPENDENT = "cell-dep";
const UNASSIGNED = "cell-unassigned";

const opened: DatabaseAdapter[] = [];
let counter = 0;

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close?.();
});

interface Rig {
  readonly db: DatabaseAdapter;
  readonly workUnit: WorkUnitRuntime;
  readonly store: LegacyMissionStateStore;
  readonly missionPk: string;
}

function promptFor(cellId: string): string {
  return `${BASE}\n\n${cellMarker(cellId, EPIC)}`;
}

function tokenPrompt(cellId: string, token: string): string {
  return `${promptFor(cellId)}\n\n<!-- swarmx:dispatch=${token} -->`;
}

function idemKey(cellId: string, attempt: number): string {
  return createHash("sha256").update(`${PROJECT}|${MISSION_ID}|${cellId}|${attempt}`).digest("hex");
}

async function createRig(): Promise<Rig> {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  opened.push(db);
  const workUnit = await setupWorkUnitRuntime(db, {
    host: { hostInstanceId: "host-1", hostname: "box", pid: 1 },
    isProcessAlive: () => true,
  });
  const mission = await createMission(db, {
    project: PROJECT,
    sessionId: SESSION,
    missionId: MISSION_ID,
    allowNonCanonicalId: true,
    mode: "dev",
    budgetPolicy: BUDGET,
  });
  for (const cellId of [OK, DEPENDENT]) {
    await assignCell(db, {
      project: PROJECT,
      cellId,
      missionPk: mission.id,
      agent: WORKER,
      ownerSessionId: SESSION,
    });
  }
  await saveCellSpec(db, {
    cellId: OK,
    missionPk: mission.id,
    specKey: "ok",
    spec: { key: "ok", title: "ok", description: "ok", files: ["src/ok.ts"], depends_on: [], kind: "work" },
    renderedPrompt: promptFor(OK),
    waived: [],
    createdAt: 1,
  });
  await saveCellSpec(db, {
    cellId: DEPENDENT,
    missionPk: mission.id,
    specKey: "dep",
    spec: { key: "dep", title: "dep", description: "dep", files: ["src/dep.ts"], depends_on: ["ok"], kind: "work" },
    renderedPrompt: promptFor(DEPENDENT),
    waived: [],
    createdAt: 2,
  });
  const ctx = createFakeContext({ agents: AGENTS, projectId: PROJECT });
  const store = createMissionStateStore(ctx.storage as unknown as MissionStorageLike, {
    projectID: PROJECT,
    listAgents: () => ctx.agent.list(),
  });
  return { db, workUnit, store, missionPk: mission.id };
}

function beforeEvent(input: Record<string, unknown>, overrides: Partial<DispatchBeforeEvent> = {}): DispatchBeforeEvent {
  return {
    tool: "subagent",
    sessionID: SESSION,
    agent: COORDINATOR,
    messageID: "msg-1",
    id: `call-${counter++}`,
    input: { agent: WORKER, ...input },
    ...overrides,
  };
}

async function refusal(
  rig: Rig,
  event: DispatchBeforeEvent,
  runtime: WorkUnitRuntime = rig.workUnit,
  store: LegacyMissionStateStore = rig.store,
): Promise<DispatchGateError> {
  const error = await gateBefore(store, event, runtime).catch((candidate: unknown) => candidate);
  expect(error).toBeInstanceOf(DispatchGateError);
  return error as DispatchGateError;
}

async function lockCleanup(rig: Rig): Promise<void> {
  await acquireWorkUnitLock(rig.db, {
    name: cleanupLockName(PROJECT),
    token: "cleanup-token",
    ownerSession: SESSION,
    now: Date.now(),
    staleAfterMs: CLEANUP_LOCK_STALE_MS,
  });
}

async function seedRetry(rig: Rig, overrides: {
  retryCellId?: string;
  retryAgent?: string;
  priorExists?: boolean;
  priorState?: string;
  priorCellId?: string;
  retryAttempt?: number;
  retryIdemKey?: string;
  retryToken?: string;
}): Promise<void> {
  const now = 1;
  if (overrides.priorExists !== false) {
    await rig.db.query(
      `INSERT INTO swarmx_work_units
         (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, worker_agent,
          budget_charge, dispatch_token, retry_of, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, 1, ?, 1, 'aaaa1111', NULL, ?, ?)`,
      [
        "prior-1", PROJECT, rig.missionPk, "call-prior", overrides.priorCellId ?? OK,
        idemKey(OK, 1), overrides.priorState ?? "CHANGES_REQUESTED", WORKER, now, now,
      ],
    );
  }
  const attempt = overrides.retryAttempt ?? 2;
  await rig.db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, worker_agent,
        budget_charge, dispatch_token, retry_of, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'RESERVED', 2, ?, 1, ?, 'prior-1', ?, ?)`,
    [
      "retry-1", PROJECT, rig.missionPk, "call-replay", overrides.retryCellId ?? OK,
      overrides.retryIdemKey ?? idemKey(OK, attempt), attempt,
      overrides.retryAgent ?? WORKER, overrides.retryToken ?? "bbbb2222", now, now,
    ],
  );
}

async function budgetChargeFor(rig: Rig, callId: string): Promise<number> {
  const row = await rig.db.query<{ budget_charge: number }>(
    "SELECT budget_charge FROM swarmx_work_units WHERE call_id = ?",
    [callId],
  );
  return Number(row.rows[0]?.budget_charge);
}

describe("gate precedence", () => {
  test("caller check wins over cleanup and marker checks", async () => {
    const rig = await createRig();
    await lockCleanup(rig);
    const error = await refusal(rig, beforeEvent({ agent: WORKER }, { agent: WORKER }));
    expect(error.reason).toBe("caller_not_coordinator");
  });

  test("prompt-string check wins over the marker check", async () => {
    const rig = await createRig();
    const error = await refusal(rig, beforeEvent({ prompt: undefined }));
    expect(error.reason).toBe("dispatch_token_missing");
  });

  test("marker check wins over the cleanup check", async () => {
    const rig = await createRig();
    await lockCleanup(rig);
    const error = await refusal(rig, beforeEvent({ prompt: "no marker here" }));
    expect(error.reason).toBe("cell_marker_missing");
  });

  test("cleanup check wins once a valid marker exists", async () => {
    const rig = await createRig();
    await lockCleanup(rig);
    const error = await refusal(rig, beforeEvent({ prompt: promptFor(OK) }));
    expect(error.reason).toBe("cleanup_in_progress");
  });

  test("mission generation wins over assignment", async () => {
    const rig = await createRig();
    const staleRuntime = {
      ...rig.workUnit,
      store: {
        ...rig.workUnit.store,
        load: async () => ({ active: true, missionID: "stale-generation" }),
      },
    } as unknown as WorkUnitRuntime;
    const error = await refusal(rig, beforeEvent({ prompt: promptFor(UNASSIGNED) }), staleRuntime);
    expect(error.reason).toBe("mission_changed");
  });

  test("prompt integrity wins over dependencies", async () => {
    const rig = await createRig();
    const error = await refusal(rig, beforeEvent({ prompt: `${BASE} tampered\n\n${cellMarker(DEPENDENT, EPIC)}` }));
    expect(error.reason).toBe("prompt_mismatch");
  });

  test("an untouched dependent cell still refuses on dependencies", async () => {
    const rig = await createRig();
    const error = await refusal(rig, beforeEvent({ prompt: promptFor(DEPENDENT) }));
    expect(error.reason).toBe("dependency_not_done");
  });

  test("a canonical agent alias is resolved to the roster canonical id", async () => {
    const rig = await createRig();
    const event = beforeEvent({ prompt: promptFor(OK), agent: "swarm-worker" });
    await gateBefore(rig.store, event, rig.workUnit);
    const rows = await rig.db.query<{ worker_agent: string }>(
      "SELECT worker_agent FROM swarmx_work_units WHERE call_id = ?",
      [event.id],
    );
    expect(rows.rows[0]?.worker_agent).toBe(WORKER);
  });

  test("a protocol mismatch carries next_actions", async () => {
    const rig = await createRig();
    await saveCellSpec(rig.db, {
      cellId: OK,
      missionPk: rig.missionPk,
      specKey: "ok",
      spec: { key: "ok", title: "ok", description: "ok", files: ["src/ok.ts"], depends_on: [], kind: "work" },
      renderedPrompt: promptFor(OK),
      protocolMode: "broker",
      waived: [],
      createdAt: 1,
    });
    const error = await refusal(rig, beforeEvent({ prompt: promptFor(OK) }));
    expect(error.reason).toBe("protocol_mismatch");
    expect(Array.isArray(error.details?.next_actions)).toBe(true);
  });
});

describe("protocol consistency refusals", () => {
  const OK_SPEC = {
    key: "ok",
    title: "ok",
    description: "ok",
    files: ["src/ok.ts"],
    depends_on: [],
    kind: "work" as const,
  };

  test("refuses an agent absent from the canonical roster at protocol check time", async () => {
    const rig = await createRig();
    const listAgents = rig.store.listAgents.bind(rig.store);
    let calls = 0;
    const store = {
      ...rig.store,
      listAgents: async () => {
        calls += 1;
        const agents = dispatchAgentList(await listAgents());
        return calls >= 3 ? agents.filter((agent) => agent.id !== WORKER) : agents;
      },
    } as LegacyMissionStateStore;
    const error = await refusal(rig, beforeEvent({ prompt: promptFor(OK) }), rig.workUnit, store);
    expect(error.reason).toBe("protocol_mismatch");
    expect(error.detail).toContain("not present in the canonical roster");
  });

  test("refuses a dispatch whose agent differs from the frozen spec agent", async () => {
    const rig = await createRig();
    await saveCellSpec(rig.db, {
      cellId: OK,
      missionPk: rig.missionPk,
      specKey: "ok",
      spec: OK_SPEC,
      renderedPrompt: promptFor(OK),
      agentCanonique: "some-other-agent",
      waived: [],
      createdAt: 1,
    });
    const error = await refusal(rig, beforeEvent({ prompt: promptFor(OK) }));
    expect(error.reason).toBe("protocol_mismatch");
    expect(error.detail).toContain("bound to agent some-other-agent");
  });

  test("refuses an agent that becomes hidden before the protocol check", async () => {
    const rig = await createRig();
    const listAgents = rig.store.listAgents.bind(rig.store);
    let calls = 0;
    const store = {
      ...rig.store,
      listAgents: async () => {
        calls += 1;
        const agents = dispatchAgentList(await listAgents());
        return calls >= 3
          ? agents.map((agent) => (agent.id === WORKER ? { ...agent, hidden: true } : agent))
          : agents;
      },
    } as LegacyMissionStateStore;
    const error = await refusal(rig, beforeEvent({ prompt: promptFor(OK) }), rig.workUnit, store);
    expect(error.reason).toBe("protocol_mismatch");
    expect(error.detail).toContain("hidden or primary");
  });

  test("refuses a native spec dispatched to an agent denied worker tools", async () => {
    const rig = await createRig();
    const listAgents = rig.store.listAgents.bind(rig.store);
    const store = {
      ...rig.store,
      listAgents: async () =>
        dispatchAgentList(await listAgents()).map((agent) =>
          agent.id === WORKER
            ? {
                ...agent,
                permissions: [{ action: "swarm_complete", resource: "swarm_complete", effect: "deny" as const }],
              }
            : agent,
        ),
    } as LegacyMissionStateStore;
    const error = await refusal(rig, beforeEvent({ prompt: promptFor(OK) }), rig.workUnit, store);
    expect(error.reason).toBe("protocol_mismatch");
    expect(error.detail).toContain("is denied swarm_complete");
  });
});

describe("retry replay identity fields", () => {
  async function replayRefusal(overrides: Parameters<typeof seedRetry>[1]): Promise<DispatchGateError> {
    const rig = await createRig();
    await seedRetry(rig, overrides);
    return refusal(rig, beforeEvent({ prompt: tokenPrompt(OK, overrides.retryToken ?? "bbbb2222") }, { id: "call-replay" }));
  }

  test("a matching replay is accepted without a new unit", async () => {
    const rig = await createRig();
    await seedRetry(rig, {});
    await gateBefore(rig.store, beforeEvent({ prompt: tokenPrompt(OK, "bbbb2222") }, { id: "call-replay" }), rig.workUnit);
    const units = await rig.db.query<{ count: number }>(
      "SELECT COUNT(id) AS count FROM swarmx_work_units",
    );
    expect(Number(units.rows[0]?.count)).toBe(2);
  });

  test("dispatch token must match", async () => {
    const rig = await createRig();
    await seedRetry(rig, {});
    const error = await refusal(rig, beforeEvent({ prompt: tokenPrompt(OK, "cccc3333") }, { id: "call-replay" }));
    expect(error.reason).toBe("dispatch_token_reused");
  });

  test("retry unit cell must match the marker", async () => {
    const error = await replayRefusal({ retryCellId: DEPENDENT });
    expect(error.reason).toBe("dispatch_token_reused");
    expect(error.detail).toContain("retry dispatch replay");
  });

  test("worker agent must match", async () => {
    const error = await replayRefusal({ retryAgent: "some-other-agent" });
    expect(error.reason).toBe("dispatch_token_reused");
  });

  test("the prior retry unit must exist", async () => {
    const error = await replayRefusal({ priorExists: false });
    expect(error.reason).toBe("dispatch_token_reused");
  });

  test("the prior unit must be CHANGES_REQUESTED", async () => {
    const error = await replayRefusal({ priorState: "DONE" });
    expect(error.reason).toBe("dispatch_token_reused");
  });

  test("the prior cell must match the marker", async () => {
    const error = await replayRefusal({ priorCellId: DEPENDENT });
    expect(error.reason).toBe("dispatch_token_reused");
  });

  test("the attempt number must follow the prior unit", async () => {
    const error = await replayRefusal({ retryAttempt: 3, retryIdemKey: idemKey(OK, 3) });
    expect(error.reason).toBe("dispatch_token_reused");
  });

  test("the idem key must be the retry key", async () => {
    const error = await replayRefusal({ retryIdemKey: "not-the-retry-key" });
    expect(error.reason).toBe("dispatch_token_reused");
  });
});

describe("budget charge", () => {
  test("a regular dispatch charges one iteration", async () => {
    const rig = await createRig();
    const event = beforeEvent({ prompt: promptFor(OK) });
    await gateBefore(rig.store, event, rig.workUnit);
    expect(await budgetChargeFor(rig, event.id)).toBe(1);
  });

  test("a follow-up purpose is free", async () => {
    const rig = await createRig();
    const event = beforeEvent({ prompt: promptFor(OK), purpose: "followup" });
    await gateBefore(rig.store, event, rig.workUnit);
    expect(await budgetChargeFor(rig, event.id)).toBe(0);
  });

  test("a read-only dispatch is free", async () => {
    const rig = await createRig();
    const event = beforeEvent({ prompt: promptFor(OK), read_only: true });
    await gateBefore(rig.store, event, rig.workUnit);
    expect(await budgetChargeFor(rig, event.id)).toBe(0);
  });
});

describe("follow-up dispatch on an existing worker session", () => {
  async function seedBound(
    rig: Rig,
    options: { sessionID?: string; cellID?: string; state?: string } = {},
  ): Promise<void> {
    await rig.db.query(
      `INSERT INTO swarmx_work_units
         (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, worker_agent,
          worker_session, budget_charge, dispatch_token, retry_of, created_at, updated_at)
       VALUES ('unit-bound', ?, ?, 'call-bound', ?, 'idem-bound', 1, ?, 1, ?, ?, 1, 'tok-bound', NULL, 1, 1)`,
      [
        PROJECT,
        rig.missionPk,
        options.cellID ?? OK,
        options.state ?? "BOUND",
        WORKER,
        options.sessionID ?? "ses-worker",
      ],
    );
  }

  test("accepts a follow-up with the bound sessionID and does not reserve a new unit", async () => {
    const rig = await createRig();
    await seedBound(rig);
    const event = beforeEvent({
      prompt: `${promptFor(OK)}\n\n## Coordinator addendum\n\nSubmit your completion.`,
      sessionID: "ses-worker",
    });
    await gateBefore(rig.store, event, rig.workUnit);
    const rows = await rig.db.query<{ count: number }>("SELECT COUNT(id) AS count FROM swarmx_work_units");
    expect(Number(rows.rows[0]?.count)).toBe(1);
    expect(await budgetChargeFor(rig, "call-bound")).toBe(1);
  });

  test("refuses a follow-up whose sessionID is not bound to a live unit of the cell", async () => {
    const rig = await createRig();
    await seedBound(rig);
    const event = beforeEvent({
      prompt: promptFor(OK),
      sessionID: "ses-other",
    });
    const error = await refusal(rig, event);
    expect(error.reason).toBe("followup_session_mismatch");
    expect(Array.isArray(error.details?.next_actions)).toBe(true);
  });

  test("refuses a follow-up bound to a unit of another cell", async () => {
    const rig = await createRig();
    await seedBound(rig, { sessionID: "ses-worker", cellID: DEPENDENT });
    const error = await refusal(
      rig,
      beforeEvent({ prompt: promptFor(OK), sessionID: "ses-worker" }),
    );
    expect(error.reason).toBe("followup_session_mismatch");
  });

  test("refuses a follow-up bound to a terminal unit", async () => {
    const rig = await createRig();
    await seedBound(rig, { sessionID: "ses-worker", state: "DONE" });
    const error = await refusal(
      rig,
      beforeEvent({ prompt: promptFor(OK), sessionID: "ses-worker" }),
    );
    expect(error.reason).toBe("followup_session_mismatch");
  });
});
