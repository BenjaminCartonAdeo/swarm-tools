/**
 * Task 2 — `confirmDraft`: the confirmation path's status precedence.
 *
 * One in-memory swarm database for the file; each test gets its own session so
 * drafts and live-mission rows never leak between cases. Confirmations are
 * called directly, with no preflight ports, because the confirm path never
 * touches the filesystem.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createInMemorySwarmMailLibSQL } from "swarm-mail";

import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import { confirmDraft } from "../src/start/mission-confirm";
import {
  cancelEmptyMission,
  guardMissionStart,
  missionHasWork,
  type MissionToolDeps,
} from "../src/start/mission-create";
import { handleStartMission, type StartMissionInput } from "../src/start/mission-tool";
import type { CellSpec } from "../src/start/types";
import type { SessionEvent } from "../src/session-events";
import type { DispatchAgentInfo, SwarmxRuntime } from "../src/types";
import { loadDraft } from "../src/workunit/drafts";
import { getMission } from "../src/workunit/mission";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/workunit/ports";
import { listCellSpecs } from "../src/workunit/specs";

const PROJECT_PATH = asProjectPath("/tmp/swarmx-mission-confirm")!;
const PROJECT = "project-confirm";

type InMemorySwarmMail = Awaited<ReturnType<typeof createInMemorySwarmMailLibSQL>>;

let swarmMail: InMemorySwarmMail;
let db: Awaited<ReturnType<InMemorySwarmMail["getDatabase"]>>;
let workUnit: WorkUnitRuntime;
let sessionCounter = 0;

const AGENTS: DispatchAgentInfo[] = [
  { id: "swarm/frontend", name: "frontend", mode: "subagent" as const, hidden: false, description: "Frontend specialist" },
  { id: "worker-api", name: "worker-api", mode: "subagent" as const, hidden: false, description: "API specialist" },
];

const PORTS = {
  exists: () => true,
  which: () => "/usr/bin/tool",
  gitStatus: async () => ({ dirty: false, files: [] as string[] }),
};

beforeAll(async () => {
  swarmMail = await createInMemorySwarmMailLibSQL("mission-confirm");
  db = await swarmMail.getDatabase();
  await hiveFor(db, PROJECT_PATH).runMigrations(PROJECT_PATH);
  workUnit = await setupWorkUnitRuntime(db);
});

afterAll(async () => {
  await swarmMail.close();
});

function runtime(): SwarmxRuntime {
  return {
    runTool: async () => {
      throw new Error("mission confirmation must not spawn a process");
    },
    listAgents: async () => ({ data: AGENTS }),
    projectID: PROJECT,
    projectPath: PROJECT_PATH,
    workUnit,
  };
}

function nextSession(): string {
  sessionCounter += 1;
  return `confirm-session-${sessionCounter}`;
}

function deps(session: string): MissionToolDeps {
  return { runtime: runtime(), db, project: PROJECT, sessionId: session, projectPath: PROJECT_PATH, referenceMode: true };
}

function cell(overrides: Partial<CellSpec> = {}): CellSpec {
  return {
    key: "api",
    title: "Build the API",
    description: "Serve the endpoint",
    files: ["src/api.ts"],
    depends_on: [],
    agent: "worker-api",
    kind: "work",
    ...overrides,
  };
}

function input(overrides: Partial<StartMissionInput> = {}): StartMissionInput {
  return {
    raw_args: "--max-spawns 20",
    task: "Ship the mission",
    cells: [cell()],
    ...overrides,
  };
}

async function draft(session: string, overrides: Partial<StartMissionInput> = {}) {
  return handleStartMission(runtime(), { sessionID: session, agent: "build", messageID: "msg", id: "call" }, input(overrides), {
    preflightPorts: PORTS,
  });
}

async function unresolvedDraft(session: string) {
  return draft(session, {
    cells: [cell({ key: "zebra", title: "Zebra wrangling", files: [], kind: "research", agent: undefined })],
  });
}

describe("confirmDraft", () => {
  test("an empty confirm is not a confirmation", async () => {
    expect(await confirmDraft(deps(nextSession()), {})).toBeNull();
    expect(await confirmDraft(deps(nextSession()), { confirm: "   " })).toBeNull();
  });

  test("an unknown hash is stale_draft with a fresh-draft action", async () => {
    const result = await confirmDraft(deps(nextSession()), { confirm: "deadbeef" });

    expect(result?.status).toBe("stale_draft");
    expect(result?.next_actions[0]?.tool).toBe("swarm_start_mission");
  });

  test("a hash mismatch is stale_draft even when an agent is unresolved", async () => {
    const session = nextSession();
    const stored = await unresolvedDraft(session);
    expect(stored.status).toBe("needs_decisions");

    const result = await confirmDraft(deps(session), { confirm: "0".repeat(64) });

    expect(result?.status).toBe("stale_draft");
  });

  test("a blank decision reason is invalid before any lookup", async () => {
    const session = nextSession();
    const result = await confirmDraft(deps(session), {
      confirm: "unknown-hash",
      decisions: { zebra: { agent: "swarm/frontend", reason: "   " } },
    });

    expect(result?.status).toBe("invalid");
    expect(result?.violations[0]?.message).toContain("reason");
    expect(await getMission(db, PROJECT, session)).toBeNull();
  });

  test("an unresolved agent with a current hash needs decisions", async () => {
    const session = nextSession();
    const stored = await unresolvedDraft(session);
    expect(stored.status).toBe("needs_decisions");

    const result = await confirmDraft(deps(session), { confirm: stored.hash });

    expect(result?.status).toBe("needs_decisions");
    expect(result?.hash).toBe(stored.hash ?? "");
    expect(result?.cells?.[0]?.agent).toBeNull();
    expect(result?.summary).toContain("| 1 | zebra — Zebra wrangling | à décider | research | – | – |");
    expect(result?.next_actions[0]?.args?.["confirm"]).toBe(stored.hash ?? "");
  });

  test("a current hash creates the mission and deletes the draft", async () => {
    const session = nextSession();
    const stored = await draft(session);
    expect(stored.status).toBe("needs_confirmation");
    expect(stored.summary).toContain("| # | Cellule | Sous-agent | Type | Dépend de | Fichiers |");
    expect(stored.summary).toContain("| 1 | api — Build the API | worker-api | work | – | src/api.ts |");
    expect(stored.summary).toContain("Vagues : V1 = api");

    const result = await confirmDraft(deps(session), { confirm: stored.hash });

    expect(result?.status).toBe("created");
    expect(result?.summary).toContain("| 1 | api — Build the API | worker-api | work | – | src/api.ts |");
    expect(result?.mission?.mission_id).toBe(`swarmx-${stored.hash}`);
    expect(await loadDraft(db, PROJECT, session)).toBeNull();
    const mission = await getMission(db, PROJECT, session);
    expect(mission?.state).toBe("OPEN");
    expect(mission?.epic_id).toBe(result?.mission?.epic_id ?? "");
    expect(result?.next_actions.filter((action) => action.tool === "subagent")).toHaveLength(1);
  });

  test("emits mission lifecycle decisions for draft, creation and confirmation", async () => {
    const session = nextSession();
    const events: SessionEvent[] = [];
    const rt: SwarmxRuntime = { ...runtime(), sessionEvents: (event) => events.push(event) };
    const stored = await handleStartMission(
      rt,
      { sessionID: session, agent: "build", messageID: "msg", id: "call" },
      input(),
      { preflightPorts: PORTS },
    );
    expect(stored.status).toBe("needs_confirmation");
    expect(events.map((event) => event.decision_type)).toContain("mission_drafted");

    const confirmed = await confirmDraft({ ...deps(session), runtime: rt }, { confirm: stored.hash });
    expect(confirmed?.status).toBe("created");

    const types = events.map((event) => event.decision_type);
    expect(types).toContain("mission_created");
    expect(types).toContain("mission_confirmed");
    const created = events.find((event) => event.decision_type === "mission_created");
    expect(created?.payload).toMatchObject({
      project: PROJECT,
      mission_id: `swarmx-${stored.hash}`,
      mode: "dev",
      cells: 1,
    });
    const confirmedEvent = events.find((event) => event.decision_type === "mission_confirmed");
    expect(confirmedEvent?.payload).toMatchObject({
      mission_id: `swarmx-${stored.hash}`,
      hash: stored.hash,
      cells: 1,
      mode: "dev",
    });
  });

  test("an already-created mission is returned without a second epic", async () => {
    const session = nextSession();
    const stored = await draft(session);
    const first = await confirmDraft(deps(session), { confirm: stored.hash });
    const mission = await getMission(db, PROJECT, session);
    const specCount = mission === null ? 0 : (await listCellSpecs(db, mission.id)).length;

    const second = await confirmDraft(deps(session), { confirm: stored.hash });

    expect(second?.status).toBe("created");
    expect(second?.mission?.mission_id).toBe(first?.mission?.mission_id ?? "");
    expect(second?.mission?.epic_id).toBe(first?.mission?.epic_id ?? "");
    expect(mission === null ? 0 : (await listCellSpecs(db, mission.id)).length).toBe(specCount);
  });
});

describe("guardMissionStart helpers", () => {
  function mockNative(cancel: (actor: unknown, args: unknown) => Promise<void>) {
    return {
      commands: { cancel },
    } as unknown as NonNullable<SwarmxRuntime["workUnit"]>;
  }

  async function insertLiveMission(sessionId: string, state = "OPEN"): Promise<{ id: string; missionId: string }> {
    const id = `pk-${sessionId}`;
    const missionId = `swarmx-live-${sessionId}`;
    await db.query(
      `INSERT INTO swarmx_missions (id, project, session_id, mission_id, state, fence, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 0, 0)`,
      [id, PROJECT, sessionId, missionId, state],
    );
    return { id, missionId };
  }

  test("cancelEmptyMission returns true and forwards the coordinator cancellation", async () => {
    const calls: unknown[][] = [];
    const native = mockNative(async (actor, args) => {
      calls.push([actor, args]);
    });

    const cancelled = await cancelEmptyMission(native, "session-cancel-ok", "pk-cancel-ok");

    expect(cancelled).toBe(true);
    expect(calls).toEqual([
      [
        { kind: "coordinator", sessionId: "session-cancel-ok" },
        { missionPk: "pk-cancel-ok", reason: "empty budget shell superseded by swarm_start_mission" },
      ],
    ]);
  });

  test("cancelEmptyMission returns false when the cancellation throws", async () => {
    const native = mockNative(async () => {
      throw new Error("concurrent close won");
    });

    expect(await cancelEmptyMission(native, "session-cancel-throw", "pk-cancel-throw")).toBe(false);
  });

  test("missionHasWork is false with zero work and true once a unit exists", async () => {
    const missionPk = "pk-has-work-check";
    expect(await missionHasWork(db, missionPk)).toBe(false);

    await db.query(
      `INSERT INTO swarmx_work_units (id, project, mission_pk, call_id, idem_key, attempt_no, state, fence, created_at, updated_at)
       VALUES ('unit-has-work', ?, ?, 'call-has-work', 'idem-has-work', 1, 'PUBLISHING', 1, 0, 0)`,
      [PROJECT, missionPk],
    );

    expect(await missionHasWork(db, missionPk)).toBe(true);
  });

  test("guardMissionStart re-queries after cancelling an empty mission and allows the start", async () => {
    const sessionId = `guard-cancel-${sessionCounter + 1}`;
    sessionCounter += 1;
    const live = await insertLiveMission(sessionId);
    const calls: unknown[][] = [];
    const native = mockNative(async (actor, args) => {
      calls.push([actor, args]);
      await db.query("UPDATE swarmx_missions SET state = 'CANCELLED' WHERE id = ?", [live.id]);
    });

    await guardMissionStart({
      runtime: { ...runtime(), workUnit: native },
      db,
      project: PROJECT,
      sessionId,
      incomingMissionId: "swarmx-incoming",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]).toMatchObject({ missionPk: live.id });
    const row = await db.query<{ state: string }>("SELECT state FROM swarmx_missions WHERE id = ?", [live.id]);
    expect(row.rows[0]?.state).toBe("CANCELLED");
  });

  test("guardMissionStart blocks when the re-queried mission is still live", async () => {
    const sessionId = `guard-still-live-${sessionCounter + 1}`;
    sessionCounter += 1;
    const live = await insertLiveMission(sessionId);
    const native = mockNative(async () => {
      // Cancellation is a no-op so the re-query still observes the live row.
    });

    await expect(
      guardMissionStart({
        runtime: { ...runtime(), workUnit: native },
        db,
        project: PROJECT,
        sessionId,
        incomingMissionId: "swarmx-incoming",
      }),
    ).rejects.toThrow(`the session already has an OPEN mission (${live.missionId})`);
  });

  test("guardMissionStart blocks every live mission when the native runtime is absent", async () => {
    const sessionId = `guard-no-native-${sessionCounter + 1}`;
    sessionCounter += 1;
    const live = await insertLiveMission(sessionId);
    const { workUnit: _omitted, ...runtimeWithoutNative } = runtime();

    await expect(
      guardMissionStart({
        runtime: runtimeWithoutNative,
        db,
        project: PROJECT,
        sessionId,
        incomingMissionId: "swarmx-incoming",
      }),
    ).rejects.toThrow(`the session already has an OPEN mission (${live.missionId})`);
  });
});
