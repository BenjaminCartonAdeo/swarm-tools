/**
 * Task 23 — a reserved cell cannot dispatch while a spec dependency has no DONE
 * unit, unless the coordinator waived it. Waivers are reversible, require a
 * reason, and surface in `swarm_mission_status`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLibSQLAdapter, createInMemorySwarmMailLibSQL, type DatabaseAdapter } from "swarm-mail";

import { gateBefore, type DispatchBeforeEvent } from "../src/dispatch";
import { createSwarmxPlugin } from "../src/index";
import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import { createMissionStateStore, type MissionStorageLike, type LegacyMissionStateStore } from "../src/state";
import { DispatchGateError, LocalToolError, type SwarmxRuntime } from "../src/types";
import { createFakeContext } from "./helpers";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/workunit/ports";
import { assignCell, createMission } from "../src/workunit/mission";
import { saveCellSpec, loadCellSpec, setWaiver } from "../src/workunit/specs";
import { runWaiveDependency } from "../src/tools/waive";
import { cellMarker } from "../src/start/prompt";
import { createDispatchHooks } from "../src/hooks/dispatch-hooks";
import type { SessionEvent } from "../src/session-events";

const PROJECT = "proj";
const SESSION = "ses-1";
const COORDINATOR = "swarm/swarm-coordinator";
const WORKER = "swarm/swarm-worker";
const EPIC = "epic-9";
const BASE = "Implement the subtask.";

const AGENTS = [
  { id: COORDINATOR, name: "swarm-coordinator", mode: "primary" as const, hidden: false, permissions: [] },
  { id: "build", name: "build", mode: "primary" as const, hidden: false, permissions: [] },
  { id: WORKER, name: "swarm-worker", mode: "subagent" as const, hidden: false, permissions: [] },
];

const BUDGET = { total: 10, perCellIterations: 3, workerShare: null, version: 1 as const };

const opened: DatabaseAdapter[] = [];
const projects: string[] = [];
let counter = 0;

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close?.();
  for (const path of projects.splice(0)) await rm(path, { recursive: true, force: true });
});

interface Rig {
  readonly db: DatabaseAdapter;
  readonly workUnit: WorkUnitRuntime;
  readonly store: LegacyMissionStateStore;
  readonly missionPk: string;
  readonly dependencyCell: string;
  readonly blockedCell: string;
}

function spec(key: string, dependsOn: string[] = []) {
  return {
    key,
    title: key,
    description: `Do ${key}.`,
    files: [`src/${key}.ts`],
    depends_on: dependsOn,
    kind: "work" as const,
  };
}

function promptFor(cellId: string): string {
  return `${BASE}\n\n${cellMarker(cellId, EPIC)}`;
}

async function createRig(options: { specForDependency?: boolean } = {}): Promise<Rig> {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  opened.push(db);
  const workUnit = await setupWorkUnitRuntime(db, {
    host: { hostInstanceId: "host-1", hostname: "box", pid: 1 },
    isProcessAlive: () => true,
  });
  const mission = await createMission(db, {
    project: PROJECT,
    sessionId: SESSION,
    missionId: "m",
    allowNonCanonicalId: true,
    mode: "dev",
    budgetPolicy: BUDGET,
  });
  const dependencyCell = "cell-a";
  const blockedCell = "cell-b";
  for (const cellId of [dependencyCell, blockedCell]) {
    await assignCell(db, {
      project: PROJECT,
      cellId,
      missionPk: mission.id,
      agent: WORKER,
      ownerSessionId: SESSION,
    });
  }
  if (options.specForDependency !== false) {
    await saveCellSpec(db, {
      cellId: dependencyCell,
      missionPk: mission.id,
      specKey: "a",
      spec: spec("a"),
      renderedPrompt: promptFor(dependencyCell),
      waived: [],
      createdAt: 1,
    });
  }
  await saveCellSpec(db, {
    cellId: blockedCell,
    missionPk: mission.id,
    specKey: "b",
    spec: spec("b", ["a"]),
    renderedPrompt: promptFor(blockedCell),
    waived: [],
    createdAt: 2,
  });
  const ctx = createFakeContext({ agents: AGENTS, projectId: PROJECT });
  const store = createMissionStateStore(ctx.storage as unknown as MissionStorageLike, {
    projectID: PROJECT,
    listAgents: () => ctx.agent.list(),
  });
  return { db, workUnit, store, missionPk: mission.id, dependencyCell, blockedCell };
}

function beforeEvent(prompt: string, id = `call-${counter++}`): DispatchBeforeEvent {
  return {
    tool: "subagent",
    sessionID: SESSION,
    agent: COORDINATOR,
    messageID: "msg-1",
    id,
    input: { agent: WORKER, prompt },
  };
}

async function dispatch(rig: Rig): Promise<void> {
  await gateBefore(rig.store, beforeEvent(promptFor(rig.blockedCell)), rig.workUnit);
}

async function refusal(rig: Rig): Promise<DispatchGateError> {
  const error = await gateBefore(rig.store, beforeEvent(promptFor(rig.blockedCell)), rig.workUnit)
    .catch((candidate: unknown) => candidate);
  expect(error).toBeInstanceOf(DispatchGateError);
  return error as DispatchGateError;
}

async function seedDoneUnit(rig: Rig, cellId: string): Promise<void> {
  await rig.db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, worker_agent, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 'DONE', 4, ?, 0, 0)`,
    [`unit-${cellId}`, PROJECT, rig.missionPk, `call-${cellId}`, cellId, `idem-${cellId}`, WORKER],
  );
}

function toolRuntime(rig: Rig): SwarmxRuntime {
  return {
    workUnit: rig.workUnit,
    listAgents: async () => AGENTS,
  } as unknown as SwarmxRuntime;
}

function toolContext(agent = COORDINATOR): Record<string, unknown> {
  return { sessionID: SESSION, agent, messageID: "m", id: `call-${counter++}` };
}

describe("dependency gate", () => {
  test("a refused dispatch reports the refusal without the prompt", async () => {
    const rig = await createRig();
    const refusals: DispatchGateError[] = [];
    const event = beforeEvent("private prompt");
    await expect(
      gateBefore(rig.store, {
        ...event,
        input: { agent: "ghost-agent", prompt: `private prompt\n\n${cellMarker(rig.blockedCell, EPIC)}` },
      }, rig.workUnit,
        (error) => refusals.push(error)),
    ).rejects.toBeInstanceOf(DispatchGateError);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.reason).toBe("agent_unknown");
    expect(refusals[0]?.cellID).toBeUndefined();
  });

  test("a throwing refusal callback does not replace the gate error", async () => {
    const rig = await createRig();
    const callbackFailure = new Error("ledger unavailable");
    let callbackError: DispatchGateError | undefined;
    const prompt = `private prompt\n\n${cellMarker(rig.blockedCell, EPIC)}`;
    const event = beforeEvent(prompt);
    const rejected = await gateBefore(rig.store, {
      ...event,
      input: { agent: "ghost-agent", prompt },
    }, rig.workUnit, (error) => {
      callbackError = error;
      throw callbackFailure;
    }).catch((error: unknown) => error);

    expect(rejected).toBeInstanceOf(DispatchGateError);
    expect(rejected).toBe(callbackError);
    expect(rejected).not.toBe(callbackFailure);
  });

  test("dispatch refusal emits one bounded ledger decision without the prompt", async () => {
    const rig = await createRig();
    const decisions: Array<Record<string, unknown>> = [];
    const prompt = "never journal this prompt";
    const longAgent = "ghost-agent".repeat(20);
    const hooks = createDispatchHooks(rig.store, {
      workUnit: rig.workUnit,
      sessionEvents: (decision: SessionEvent) => decisions.push(decision as unknown as Record<string, unknown>),
    } as unknown as SwarmxRuntime, {
      acquire: async () => true,
      release: async () => true,
    }, () => undefined);

    await expect(hooks.before({
      ...beforeEvent(prompt),
      input: { agent: longAgent, prompt: `${prompt}\n\n${cellMarker(rig.blockedCell, EPIC)}` },
    })).rejects.toBeInstanceOf(DispatchGateError);

    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      session_id: SESSION,
      epic_id: "",
      event_type: "DECISION",
      decision_type: "dispatch_refused",
    });
    const payload = decisions[0]?.payload as Record<string, unknown>;
    expect(payload).toMatchObject({
      agent: longAgent.slice(0, 100),
      reason_code: "agent_unknown",
    });
    expect((payload.agent as string).length).toBe(100);
    expect((payload.message as string).length).toBeLessThanOrEqual(500);
    expect(payload).not.toHaveProperty("prompt");
    expect(JSON.stringify(decisions)).not.toContain(prompt);
  });

  test("a dependency without a DONE unit blocks the dispatch and names it", async () => {
    const rig = await createRig();
    const error = await refusal(rig);
    expect(error.reason).toBe("dependency_not_done");
    expect(error.details).toMatchObject({ dependency_id: "a", dependency_status: "not_started" });
    expect(error.detail).toContain("a");
  });

  test("a DONE dependency lets the dispatch through", async () => {
    const rig = await createRig();
    await seedDoneUnit(rig, rig.dependencyCell);
    await dispatch(rig);
  });

  test("waiving the dependency lets the dispatch through; revoking blocks again", async () => {
    const rig = await createRig();
    await setWaiver(rig.db, { cellId: rig.blockedCell, dependencyId: "a", reason: "upstream landed elsewhere" });
    await dispatch(rig);

    await setWaiver(rig.db, { cellId: rig.blockedCell, dependencyId: "a", reason: "", revoke: true });
    expect((await refusal(rig)).reason).toBe("dependency_not_done");
  });

  test("a dependency key with no spec row still blocks", async () => {
    const rig = await createRig({ specForDependency: false });
    const error = await refusal(rig);
    expect(error.reason).toBe("dependency_not_done");
    expect(error.details).toMatchObject({ dependency_id: "a", dependency_status: "not_started" });
  });
});

describe("swarm_waive_dependency", () => {
  test("records a waiver with its reason and timestamp, idempotently", async () => {
    const rig = await createRig();
    const input = { cell_id: rig.blockedCell, dependency_id: "a", reason: "  upstream merged  " };
    const first = await runWaiveDependency(toolRuntime(rig), toolContext(), input);
    const second = await runWaiveDependency(toolRuntime(rig), toolContext(), input);
    expect(first.output).toMatchObject({ cell_id: rig.blockedCell, dependency_id: "a", waived: true });
    expect(second.output).toMatchObject({ waived: true });
    const row = await loadCellSpec(rig.db, rig.blockedCell);
    expect(row?.waived).toHaveLength(1);
    expect(row?.waived[0]).toMatchObject({ dependencyId: "a", reason: "upstream merged" });
    expect(row?.waived[0]?.at).toBeGreaterThan(0);
  });

  test("revoking removes the waiver", async () => {
    const rig = await createRig();
    await runWaiveDependency(toolRuntime(rig), toolContext(), {
      cell_id: rig.blockedCell,
      dependency_id: "a",
      reason: "ok",
    });
    const revoked = await runWaiveDependency(toolRuntime(rig), toolContext(), {
      cell_id: rig.blockedCell,
      dependency_id: "a",
      reason: "",
      revoke: true,
    });
    expect(revoked.output).toMatchObject({ waived: false, waived_dependencies: [] });
    expect((await loadCellSpec(rig.db, rig.blockedCell))?.waived).toEqual([]);
  });

  test("a blank reason is refused", async () => {
    const rig = await createRig();
    const error = await runWaiveDependency(toolRuntime(rig), toolContext(), {
      cell_id: rig.blockedCell,
      dependency_id: "a",
      reason: "   ",
    }).catch((candidate: unknown) => candidate);
    expect(error).toBeInstanceOf(LocalToolError);
    expect((error as LocalToolError).code).toBe("invalid_input");
  });

  test("a cell that is not a declared dependency is refused", async () => {
    const rig = await createRig();
    const error = await runWaiveDependency(toolRuntime(rig), toolContext(), {
      cell_id: rig.blockedCell,
      dependency_id: "z",
      reason: "not a dependency",
    }).catch((candidate: unknown) => candidate);
    expect(error).toBeInstanceOf(LocalToolError);
    expect((error as LocalToolError).code).toBe("invalid_input");
  });

  test("a non-coordinator is refused", async () => {
    const rig = await createRig();
    const error = await runWaiveDependency(toolRuntime(rig), toolContext(WORKER), {
      cell_id: rig.blockedCell,
      dependency_id: "a",
      reason: "sneaky",
    }).catch((candidate: unknown) => candidate);
    expect(error).toBeInstanceOf(LocalToolError);
    expect((error as LocalToolError).code).toBe("conflict");
  });
});

interface MissionRow {
  cells?: Array<{
    cell_id: string;
    derived_status: string;
    blocked_by: string[];
    waived_dependencies?: Array<{ dependency_id: string; reason: string; at: number }>;
  }>;
}

async function createPluginRig(): Promise<{
  db: DatabaseAdapter;
  projectPath: string;
  tool: { execute(args: Record<string, unknown>, context: Record<string, unknown>): Promise<{ output?: unknown }> };
}> {
  const swarmMail = await createInMemorySwarmMailLibSQL(`dependency-gate-${counter++}`);
  const db = await swarmMail.getDatabase();
  opened.push(db);
  const projectPath = await mkdtemp(join(tmpdir(), "swarmx-dependency-gate-"));
  projects.push(projectPath);
  const path = asProjectPath(projectPath)!;
  await hiveFor(db, path).runMigrations(path);

  const ctx = createFakeContext({ projectId: PROJECT, projectPath, agents: AGENTS });
  const plugin = createSwarmxPlugin({ workUnitDatabase: async () => db });
  await plugin.setup(ctx as never);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const transform = ctx.captures.toolTransforms[0];
  if (transform === undefined) throw new Error("the plugin registered no tool transform");
  const editor = ctx.createEditor();
  transform(editor);
  const tool = editor.list().find((entry) => entry.name === "swarm_mission_status");
  if (tool === undefined) throw new Error("swarm_mission_status is not registered");
  return { db, projectPath, tool };
}

describe("swarm_mission_status waivers", () => {
  test("a waived dependency leaves blocked_by and appears with its reason and timestamp", async () => {
    const rig = await createPluginRig();
    const path = asProjectPath(rig.projectPath)!;
    const hive = hiveFor(rig.db, path);
    const epic = await hive.createCell(path, { title: "epic", type: "epic" }, path);
    const dependency = await hive.createCell(path, { title: "dep", type: "task", parent_id: epic.id }, path);
    const blocked = await hive.createCell(path, { title: "blocked", type: "task", parent_id: epic.id }, path);
    await hive.addDependency(path, blocked.id, dependency.id, "blocks", {}, path);

    const mission = await createMission(rig.db, {
      project: PROJECT,
      sessionId: SESSION,
      missionId: "m1",
      allowNonCanonicalId: true,
      epicId: epic.id,
      mode: "dev",
      budgetPolicy: BUDGET,
    });
    await saveCellSpec(rig.db, {
      cellId: dependency.id,
      missionPk: mission.id,
      specKey: "dep",
      spec: spec("dep"),
      renderedPrompt: promptFor(dependency.id),
      waived: [],
      createdAt: 1,
    });
    await saveCellSpec(rig.db, {
      cellId: blocked.id,
      missionPk: mission.id,
      specKey: "blocked",
      spec: spec("blocked", ["dep"]),
      renderedPrompt: promptFor(blocked.id),
      waived: [],
      createdAt: 2,
    });

    const context = { sessionID: SESSION, agent: COORDINATOR, messageID: "m", id: "call-status" };
    const before = (await rig.tool.execute({}, context)).output as { missions: MissionRow[] };
    const beforeRow = before.missions.find((row) =>
      (row as unknown as { sessionID: string }).sessionID === SESSION,
    );
    const beforeCell = beforeRow?.cells?.find((cell) => cell.cell_id === blocked.id);
    expect(beforeCell?.blocked_by).toEqual([dependency.id]);

    await setWaiver(rig.db, { cellId: blocked.id, dependencyId: "dep", reason: "merged upstream", now: 1234 });

    const after = (await rig.tool.execute({}, context)).output as { missions: MissionRow[] };
    const afterRow = after.missions.find((row) =>
      (row as unknown as { sessionID: string }).sessionID === SESSION,
    );
    const afterCell = afterRow?.cells?.find((cell) => cell.cell_id === blocked.id);
    expect(afterCell?.blocked_by).toEqual([]);
    expect(afterCell?.derived_status).toBe("not_started");
    expect(afterCell?.waived_dependencies).toEqual([
      { dependency_id: "dep", reason: "merged upstream", at: 1234 },
    ]);
  });
});
