/**
 * Task 3 — the fresh-draft path: status precedence and the build/persist split.
 *
 * One in-memory swarm database for the file; each test gets its own session so
 * drafts and live-mission rows never leak between cases. `buildDraft` is called
 * directly where the draft-storage count matters; `handleStartMission` covers
 * the persist step (`--auto`, `--fast`, `--confirm-only`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { createInMemorySwarmMailLibSQL } from "swarm-mail";

import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import type { SessionEvent } from "../src/session-events";
import type { MissionToolDeps } from "../src/start/mission-create";
import { buildDraft, type DraftBuild, type DraftRefusal, type DraftToolDeps } from "../src/start/mission-draft";
import { handleStartMission, type StartMissionInput } from "../src/start/mission-tool";
import type { CellSpec } from "../src/start/types";
import type { DispatchAgentInfo, SwarmxRuntime } from "../src/types";
import { loadDraft } from "../src/workunit/drafts";
import { createMission, getMission } from "../src/workunit/mission";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/workunit/ports";

const PROJECT_PATH = asProjectPath("/tmp/swarmx-mission-draft")!;
const PROJECT = "project-draft";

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

const DIRTY_PORTS = {
  ...PORTS,
  gitStatus: async () => ({ dirty: true, files: ["src/api.ts"] }),
};

beforeAll(async () => {
  swarmMail = await createInMemorySwarmMailLibSQL("mission-draft");
  db = await swarmMail.getDatabase();
  await hiveFor(db, PROJECT_PATH).runMigrations(PROJECT_PATH);
  workUnit = await setupWorkUnitRuntime(db);
});

afterAll(async () => {
  await swarmMail.close();
});

function runtime(events?: SessionEvent[]): SwarmxRuntime {
  return {
    runTool: async () => {
      throw new Error("the draft path must not spawn a process");
    },
    listAgents: async () => ({ data: AGENTS }),
    projectID: PROJECT,
    projectPath: PROJECT_PATH,
    workUnit,
    ...(events === undefined ? {} : { sessionEvents: (event: SessionEvent) => events.push(event) }),
  };
}

function nextSession(): string {
  sessionCounter += 1;
  return `draft-session-${sessionCounter}`;
}

function deps(session: string): MissionToolDeps {
  return { runtime: runtime(), db, project: PROJECT, sessionId: session, projectPath: PROJECT_PATH, referenceMode: true };
}

function draftDeps(session: string, ports = PORTS): DraftToolDeps {
  return {
    ...deps(session),
    ports,
    readText: (path: string) => readFile(path, "utf8"),
    now: () => 1_700_000_000_000,
  };
}

/** Narrows a build result to its refusal branch, failing loudly if it built. */
function refusal(built: DraftBuild): DraftRefusal {
  if (built.status === "ready") throw new Error("expected a refusal, got a ready draft");
  return built;
}

async function buildRefusal(deps: DraftToolDeps, input: StartMissionInput): Promise<DraftRefusal> {
  return refusal(await buildDraft(deps, input));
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

function zebra(overrides: Partial<CellSpec> = {}): CellSpec {
  return cell({ key: "zebra", title: "Zebra wrangling", files: [], kind: "research", agent: undefined, ...overrides });
}

function input(overrides: Partial<StartMissionInput> = {}): StartMissionInput {
  return { raw_args: "--max-spawns 20", task: "Ship the mission", cells: [cell()], ...overrides };
}

async function run(
  session: string,
  overrides: Partial<StartMissionInput> = {},
  ports = PORTS,
  events?: SessionEvent[],
) {
  return handleStartMission(
    runtime(events),
    { sessionID: session, agent: "build", messageID: "msg", id: "call" },
    input(overrides),
    { preflightPorts: ports },
  );
}

/** Wraps the database to count draft upserts, so "exactly once" is observable. */
function countingDeps(session: string): { deps: DraftToolDeps; saves: () => number } {
  let saves = 0;
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === "query") {
        return async (sql: string, params?: unknown[]) => {
          if (typeof sql === "string" && sql.includes("INSERT INTO swarmx_mission_drafts")) saves += 1;
          return target.query(sql, params);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { deps: { ...draftDeps(session), db: proxy }, saves: () => saves };
}

describe("buildDraft precedence", () => {
  test("an invalid cell and an unresolved agent refuse as invalid", async () => {
    const session = nextSession();
    const built = await buildRefusal(draftDeps(session), input({ cells: [zebra(), cell({ files: [] })] }));

    expect(built.status).toBe("invalid");
    expect(built.violations?.map((violation) => violation.code)).toContain("empty_files");
    expect(await loadDraft(db, PROJECT, session)).toBeNull();
    expect(await getMission(db, PROJECT, session)).toBeNull();
  });

  test("--auto with an unresolved agent needs decisions and stores the draft exactly once", async () => {
    const session = nextSession();
    const counted = countingDeps(session);
    const captured: SessionEvent[] = [];
    const built = await buildRefusal(
      { ...counted.deps, runtime: runtime(captured) },
      input({ raw_args: "--auto --max-spawns 20", cells: [zebra(), cell()] }),
    );

    expect(built.status).toBe("needs_decisions");
    expect(counted.saves()).toBe(1);
    expect(await loadDraft(db, PROJECT, session)).not.toBeNull();
    expect(await getMission(db, PROJECT, session)).toBeNull();
    expect(captured).toContainEqual(expect.objectContaining({
      decision_type: "mission_drafted",
      payload: expect.objectContaining({
        cells: 2,
        unresolved: 1,
        unresolved_cells: ["zebra"],
        cell_keys: ["zebra", "api"],
      }),
    }));
  });

  test("--auto over budget without --accept-risk is invalid and stores nothing", async () => {
    const session = nextSession();
    const built = await buildRefusal(
      draftDeps(session),
      input({ raw_args: "--auto --max-spawns 2", cells: [cell(), cell({ key: "ui", files: ["src/ui.tsx"] })] }),
    );

    expect(built.status).toBe("invalid");
    expect(built.violations?.map((violation) => violation.code)).toContain("budget_exceeded");
    expect(await loadDraft(db, PROJECT, session)).toBeNull();
    expect(await getMission(db, PROJECT, session)).toBeNull();
  });

  test("--grill wins over an invalid cell because it returns before validation", async () => {
    const session = nextSession();
    const built = await buildRefusal(draftDeps(session), input({ raw_args: "--grill --max-spawns 20", cells: [] }));

    expect(built.status).toBe("needs_confirmation");
    expect(built.next_actions?.some((action) => action.tool === "question")).toBe(true);
    expect(built.violations).toEqual([]);
    expect(await loadDraft(db, PROJECT, session)).toBeNull();
  });

  test("a plan import error suppresses the explicit no_cells and reports plan_import", async () => {
    const session = nextSession();
    const built = await buildRefusal(
      draftDeps(session),
      input({ cells: undefined, plan_path: `/tmp/does-not-exist-${session}.md` }),
    );

    const codes = built.violations.map((violation) => violation.code);
    expect(built.status).toBe("invalid");
    expect(codes).toContain("plan_import");
    // The plan-import block skips its own `no_cells`; only validateCellSpecs may add one.
    expect(codes.filter((code) => code === "no_cells")).toHaveLength(1);
  });

  test("an OPEN mission is invalid before the unresolved-agent check", async () => {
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

    const built = await buildRefusal(draftDeps(session), input({ cells: [zebra()] }));

    expect(built.status).toBe("invalid");
    expect(built.summary).toContain("OPEN");
    expect(await loadDraft(db, PROJECT, session)).toBeNull();
  });

  test("a blocking preflight and a semantic violation refuse as invalid, naming the block", async () => {
    const session = nextSession();
    const built = await buildRefusal(
      draftDeps(session, DIRTY_PORTS),
      input({ cells: [cell(), cell()] }),
    );

    expect(built.status).toBe("invalid");
    expect(built.violations?.map((violation) => violation.code)).toContain("duplicate_key");
    expect(built.summary).toContain("dirty_tree");
  });

  test("the fresh path ignores input.decisions", async () => {
    const session = nextSession();
    const built = await buildRefusal(
      draftDeps(session),
      input({
        cells: [zebra()],
        decisions: { zebra: { agent: "swarm/frontend", reason: "Only agent able to read the zebra" } },
      }),
    );

    expect(built.status).toBe("needs_decisions");
    expect(built.cells?.[0]?.agent).toBeNull();
  });
});

describe("persistDraft", () => {
  test("--auto with resolved agents creates the mission", async () => {
    const session = nextSession();
    const result = await run(session, { raw_args: "--auto --max-spawns 20" });

    expect(result.status).toBe("created");
    expect((await getMission(db, PROJECT, session))?.state).toBe("OPEN");
  });

  test("--fast alone saves the draft and asks for confirmation", async () => {
    const session = nextSession();
    const captured: SessionEvent[] = [];
    const result = await run(session, { raw_args: "--fast --max-spawns 20" }, PORTS, captured);

    expect(result.status).toBe("needs_confirmation");
    expect(await loadDraft(db, PROJECT, session)).not.toBeNull();
    expect(await getMission(db, PROJECT, session)).toBeNull();
    expect(captured).toContainEqual(expect.objectContaining({
      decision_type: "mission_drafted",
      payload: expect.objectContaining({ cells: 1, cell_keys: ["api"] }),
    }));
    expect(captured.find((event) => event.decision_type === "mission_drafted")?.payload).not.toHaveProperty("unresolved_cells");
  });

  test("--confirm-only stays a no-op: it drafts like a plain call", async () => {
    const session = nextSession();
    const result = await run(session, { raw_args: "--confirm-only --max-spawns 20" });

    expect(result.status).toBe("needs_confirmation");
    expect(result.hash).toBeDefined();
    expect(await getMission(db, PROJECT, session)).toBeNull();
  });
});
