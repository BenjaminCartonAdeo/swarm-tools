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
import type { MissionToolDeps } from "../src/start/mission-create";
import { handleStartMission, type StartMissionInput } from "../src/start/mission-tool";
import type { CellSpec } from "../src/start/types";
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
    expect(result?.next_actions[0]?.args?.["confirm"]).toBe(stored.hash ?? "");
  });

  test("a current hash creates the mission and deletes the draft", async () => {
    const session = nextSession();
    const stored = await draft(session);
    expect(stored.status).toBe("needs_confirmation");

    const result = await confirmDraft(deps(session), { confirm: stored.hash });

    expect(result?.status).toBe("created");
    expect(result?.mission?.mission_id).toBe(`swarmx-${stored.hash}`);
    expect(await loadDraft(db, PROJECT, session)).toBeNull();
    const mission = await getMission(db, PROJECT, session);
    expect(mission?.state).toBe("OPEN");
    expect(mission?.epic_id).toBe(result?.mission?.epic_id ?? "");
    expect(result?.next_actions.filter((action) => action.tool === "subagent")).toHaveLength(1);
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
