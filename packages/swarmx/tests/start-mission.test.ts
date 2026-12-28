/**
 * Task 21 — `swarm_start_mission`: draft, confirm, create.
 *
 * One in-memory swarm database for the file; each test gets its own session so
 * drafts and live-mission conflicts never leak between cases. The preflight
 * ports are deterministic and never touch the real filesystem or git.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createInMemorySwarmMailLibSQL } from "swarm-mail";

import { ALL_SPECS } from "../src/catalog";
import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import { cellMarker } from "../src/roster";
import { handleStartMission, type StartMissionInput } from "../src/start/mission-tool";
import type { CellSpec } from "../src/start/types";
import type { SwarmxRuntime, DispatchAgentInfo } from "../src/types";
import { loadDraft } from "../src/workunit/drafts";
import { createMission, getMission } from "../src/workunit/mission";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/workunit/ports";
import { listCellSpecs } from "../src/workunit/specs";

const PROJECT_PATH = asProjectPath("/tmp/swarmx-start-mission")!;
const PROJECT = "project-1";

type InMemorySwarmMail = Awaited<ReturnType<typeof createInMemorySwarmMailLibSQL>>;

let swarmMail: InMemorySwarmMail;
let db: Awaited<ReturnType<InMemorySwarmMail["getDatabase"]>>;
let workUnit: WorkUnitRuntime;
let sessionCounter = 0;

const AGENTS: DispatchAgentInfo[] = [
  { id: "swarm/frontend", name: "frontend", mode: "subagent" as const, hidden: false, description: "Frontend specialist" },
  { id: "worker-api", name: "worker-api", mode: "subagent" as const, hidden: false, description: "API specialist" },
  { id: "worker-ui", name: "worker-ui", mode: "subagent" as const, hidden: false, description: "UI specialist" },
];

const PORTS = {
  exists: () => true,
  which: () => "/usr/bin/tool",
  gitStatus: async () => ({ dirty: false, files: [] as string[] }),
};

beforeAll(async () => {
  swarmMail = await createInMemorySwarmMailLibSQL("start-mission");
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
      throw new Error("swarm_start_mission must not spawn a process");
    },
    listAgents: async () => ({ data: AGENTS }),
    projectID: PROJECT,
    projectPath: PROJECT_PATH,
    workUnit,
  };
}

function nextSession(): string {
  sessionCounter += 1;
  return `session-${sessionCounter}`;
}

function context(session: string) {
  return { sessionID: session, agent: "build", messageID: "msg", id: "call" };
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
    cells: [cell(), cell({ key: "ui", title: "Build the UI", files: ["src/ui.tsx"], depends_on: ["api"], agent: "worker-ui" })],
    ...overrides,
  };
}

async function run(session: string, overrides: Partial<StartMissionInput> = {}, options = {}) {
  return handleStartMission(runtime(), context(session), input(overrides), {
    preflightPorts: PORTS,
    ...options,
  });
}

describe("swarm_start_mission", () => {
  test("is registered in the catalogue", () => {
    const spec = ALL_SPECS.find((entry) => entry.name === "swarm_start_mission");
    expect(spec).toBeDefined();
    expect(spec?.kind).toBe("local");
  });

  test("invalid input stores nothing", async () => {
    const session = nextSession();
    const result = await run(session, { task: "   ", cells: [] });

    expect(result.status).toBe("invalid");
    expect(result.violations.map((violation) => violation.code)).toContain("no_cells");
    expect(await loadDraft(db, PROJECT, session)).toBeNull();
    expect(await getMission(db, PROJECT, session)).toBeNull();
  });

  test("valid input returns needs_confirmation with a hash and creates nothing", async () => {
    const session = nextSession();
    const result = await run(session);

    expect(result.status).toBe("needs_confirmation");
    expect(result.hash).toBeDefined();
    expect(result.cells?.map((entry) => entry.key)).toEqual(["api", "ui"]);
    expect(result.next_actions[0]?.tool).toBe("swarm_start_mission");
    const draft = await loadDraft(db, PROJECT, session);
    expect(draft?.hash).toBe(result.hash ?? "");
    expect(await getMission(db, PROJECT, session)).toBeNull();
  });

  test("confirm creates the mission, deletes the draft and lists only ready cells", async () => {
    const session = nextSession();
    const draft = await run(session);
    const result = await handleStartMission(
      runtime(),
      context(session),
      { confirm: draft.hash },
      { preflightPorts: PORTS },
    );

    expect(result.status).toBe("created");
    expect(result.mission?.mission_id).toMatch(/^swarmx-/);
    expect(await loadDraft(db, PROJECT, session)).toBeNull();

    const mission = await getMission(db, PROJECT, session);
    expect(mission?.mode).toBe("dev");
    expect(mission?.epic_id).toBe(result.mission?.epic_id ?? "");

    const dispatch = result.next_actions.filter((action) => action.tool === "subagent");
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]?.args?.["agent"]).toBe("worker-api");
    expect(String(dispatch[0]?.args?.["description"]).split(/\s+/).length).toBeLessThanOrEqual(5);
    expect(String(dispatch[0]?.args?.["prompt"]).length).toBeGreaterThan(0);
  });

  test("confirming twice returns the same ids", async () => {
    const session = nextSession();
    const draft = await run(session);
    const first = await handleStartMission(runtime(), context(session), { confirm: draft.hash }, { preflightPorts: PORTS });
    const second = await handleStartMission(runtime(), context(session), { confirm: draft.hash }, { preflightPorts: PORTS });

    expect(first.status).toBe("created");
    expect(second.status).toBe("created");
    expect(second.mission?.mission_id).toBe(first.mission?.mission_id ?? "");
    expect(second.mission?.epic_id).toBe(first.mission?.epic_id ?? "");
    expect(second.next_actions.filter((action) => action.tool === "subagent")).toHaveLength(1);
  });

  test("confirming an overwritten draft returns stale_draft", async () => {
    const session = nextSession();
    const old = await run(session, { task: "First draft" });
    const fresh = await run(session, { task: "Second draft" });
    expect(fresh.hash).not.toBe(old.hash);

    const result = await handleStartMission(runtime(), context(session), { confirm: old.hash }, { preflightPorts: PORTS });
    expect(result.status).toBe("stale_draft");
    expect(result.next_actions.length).toBeGreaterThan(0);
  });

  test("--auto creates at the first call", async () => {
    const session = nextSession();
    const result = await run(session, { raw_args: "--auto --max-spawns 20" });

    expect(result.status).toBe("created");
    expect(await loadDraft(db, PROJECT, session)).toBeNull();
    expect((await getMission(db, PROJECT, session))?.state).toBe("OPEN");
  });

  test("--auto stops at needs_decisions when an agent cannot be resolved", async () => {
    const session = nextSession();
    const result = await run(session, {
      raw_args: "--auto --max-spawns 20",
      cells: [cell({ key: "zebra", title: "Zebra wrangling", files: [], kind: "research", agent: undefined })],
    });

    expect(result.status).toBe("needs_decisions");
    expect(await getMission(db, PROJECT, session)).toBeNull();
    expect(await loadDraft(db, PROJECT, session)).not.toBeNull();
    expect(result.cells?.[0]?.agent).toBeNull();
  });

  test("a decision without a reason is invalid", async () => {
    const session = nextSession();
    const draft = await run(session, {
      cells: [cell({ key: "zebra", title: "Zebra wrangling", files: [], kind: "research", agent: undefined })],
    });
    expect(draft.status).toBe("needs_decisions");

    const result = await handleStartMission(
      runtime(),
      context(session),
      { confirm: draft.hash, decisions: { zebra: { agent: "swarm/frontend", reason: "   " } } },
      { preflightPorts: PORTS },
    );
    expect(result.status).toBe("invalid");
    expect(await getMission(db, PROJECT, session)).toBeNull();
  });

  test("a decision with a reason creates the mission", async () => {
    const session = nextSession();
    const draft = await run(session, {
      cells: [cell({ key: "zebra", title: "Zebra wrangling", files: [], kind: "research", agent: undefined })],
    });
    const result = await handleStartMission(
      runtime(),
      context(session),
      { confirm: draft.hash, decisions: { zebra: { agent: "swarm/frontend", reason: "Only agent able to read the zebra" } } },
      { preflightPorts: PORTS },
    );

    expect(result.status).toBe("created");
    expect(result.cells?.[0]?.agent).toBe("swarm/frontend");
  });

  test("accept_risk is ignored under --auto unless --accept-risk is typed", async () => {
    const session = nextSession();
    const ignored = await run(session, {
      raw_args: "--auto --max-spawns 2",
      accept_risk: true,
    });
    expect(ignored.status).toBe("invalid");
    expect(ignored.violations.map((violation) => violation.code)).toContain("budget_exceeded");

    const accepted = await run(nextSession(), {
      raw_args: "--auto --max-spawns 2 --accept-risk",
    });
    expect(accepted.status).toBe("created");
  });

  test("mode defaults to audit when no cell is work", async () => {
    const session = nextSession();
    const result = await run(session, {
      raw_args: "--auto --max-spawns 20",
      cells: [
        cell({ key: "audit", title: "Audit the code", files: [], kind: "audit", agent: "worker-api" }),
        cell({ key: "publish", title: "Publish notes", files: [], kind: "publish", depends_on: ["audit"], agent: "worker-ui" }),
      ],
    });

    expect(result.status).toBe("created");
    expect((await getMission(db, PROJECT, session))?.mode).toBe("audit");
  });

  test("an already OPEN mission for the session is a conflict with next actions", async () => {
    const session = nextSession();
    await createMission(db, {
      project: PROJECT,
      sessionId: session,
      missionId: "existing",
      allowNonCanonicalId: true,
      epicId: null,
      mode: "dev",
      budgetPolicy: { total: 10, perCellIterations: 2, workerShare: null, version: 1 },
    });

    const result = await run(session);
    expect(result.status).toBe("invalid");
    expect(result.summary).toContain("OPEN");
    expect(result.next_actions.length).toBeGreaterThan(0);
    expect(await loadDraft(db, PROJECT, session)).toBeNull();
  });

  test("--grill returns a question action before drafting", async () => {
    const session = nextSession();
    const result = await run(session, { raw_args: "--grill --max-spawns 20" });

    expect(result.next_actions.some((action) => action.tool === "question")).toBe(true);
    expect(result.hash).toBeUndefined();
    expect(await loadDraft(db, PROJECT, session)).toBeNull();
    expect(await getMission(db, PROJECT, session)).toBeNull();
  });

  test("plan_path import errors surface as plan_import violations", async () => {
    const session = nextSession();
    const path = `/tmp/swarmx-start-mission-plan-${session}.md`;
    await Bun.write(path, "# Plan\n\nNo fenced block here.\n");

    const result = await run(session, { cells: undefined, plan_path: path });
    expect(result.status).toBe("invalid");
    expect(result.violations.map((violation) => violation.code)).toContain("plan_import");
    expect(await loadDraft(db, PROJECT, session)).toBeNull();
  });

  test("plan_path is read and its cells are drafted", async () => {
    const session = nextSession();
    const path = `/tmp/swarmx-start-mission-plan-${session}.md`;
    const block = {
      task: "Imported mission",
      cells: [
        { key: "one", title: "One", description: "First", files: ["src/one.ts"], depends_on: [], kind: "work", agent: "worker-api" },
      ],
    };
    await Bun.write(path, ["```swarmx-mission", JSON.stringify(block), "```", ""].join("\n"));

    const result = await run(session, { cells: undefined, task: undefined, plan_path: path });
    expect(result.status).toBe("needs_confirmation");
    expect(result.cells?.map((entry) => entry.key)).toEqual(["one"]);
  });

  test("reference mode sends the cell marker alone as the dispatch prompt", async () => {
    const session = nextSession();
    const result = await run(
      session,
      {
        raw_args: "--auto --max-spawns 20",
        cells: [cell()],
      },
      { referenceMode: true },
    );

    expect(result.status).toBe("created");
    const cellId = result.cells?.[0]?.cell_id ?? "";
    const epicId = result.mission?.epic_id ?? "";
    const dispatch = result.next_actions.find((action) => action.tool === "subagent");
    expect(dispatch?.args?.["prompt"]).toBe(cellMarker(cellId, epicId));
  });

  test("--jira is recorded in meta_json", async () => {
    const session = nextSession();
    const result = await run(session, { raw_args: "--auto --max-spawns 20 --jira SPOM-5988" });
    expect(result.status).toBe("created");

    const mission = await getMission(db, PROJECT, session);
    const meta = JSON.parse(String(mission?.meta_json)) as { jira_key?: string };
    expect(meta.jira_key).toBe("SPOM-5988");
  });

  test("frozen specs are stored once per cell", async () => {
    const session = nextSession();
    const result = await run(session, { raw_args: "--auto --max-spawns 20" });
    const mission = await getMission(db, PROJECT, session);
    expect(mission).not.toBeNull();
    const specs = await listCellSpecs(db, mission!.id);
    expect(specs.map((spec) => spec.specKey).sort()).toEqual(["api", "consolidation", "ui"]);
    expect(specs.filter((spec) => spec.specKey === "consolidation")).toHaveLength(1);
  });
});
