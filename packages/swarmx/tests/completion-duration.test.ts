/**
 * Completion duration provenance.
 *
 * A worker that calls `swarm_complete` without `start_time` has recorded no
 * start of its work. The submission clock (`Date.now()`) is not a measurement:
 * using it turns 18 minutes of work into a 269 s duration. The WorkUnit's
 * `created_at` is the assignment time, so the evidence start and every derived
 * duration must come from it — the lenient path still succeeds.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";

import { extractCellMarker } from "../src/dispatch";
import { createSwarmxPlugin, setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/index";
import type { CellMarker } from "../src/types";
import { createMission, listUnits } from "../src/workunit/mission";
import { saveCellSpec } from "../src/workunit/specs";
import type { MissionActor } from "../src/workunit/commands";
import type { WorkUnitEffectPorts } from "../src/workunit/effects";
import { createFakeContext, type FakeAgentInfo } from "./helpers";
import type { FakeToolInfo } from "./helpers";

const PROJECT = "adeo";
const SESSION = "ses-1";
const WORKER_SESSION = "ses-worker";
const WORKER_AGENT = "swarm/swarm-worker";
const COORDINATOR = "swarm/swarm-coordinator";

type FakeHive = Map<string, { status: string; completion_operation_id?: string }>;

const GATE_AGENTS: readonly FakeAgentInfo[] = [
  { id: "build", name: "build", mode: "primary", hidden: false, permissions: [] },
  { id: COORDINATOR, name: "swarm-coordinator", mode: "primary", hidden: false, permissions: [] },
  { id: WORKER_AGENT, name: "swarm-worker", mode: "subagent", hidden: false, permissions: [] },
];

const openedDatabases: DatabaseAdapter[] = [];

afterEach(async () => {
  for (const db of openedDatabases.splice(0)) await db.close?.();
});

function fakeHivePorts(hive: FakeHive) {
  return (
    _runTool: Parameters<WorkUnitRuntime["createEffectPorts"]>[0],
    fallback: () => WorkUnitEffectPorts,
  ): WorkUnitEffectPorts => ({
    ...fallback(),
    readHiveCell: async (_projectPath, cellId) => {
      const cell = hive.get(cellId);
      if (cell === undefined) return { status: "open" };
      return {
        status: cell.status,
        ...(cell.completion_operation_id === undefined
          ? {}
          : { completionOperationId: cell.completion_operation_id }),
      };
    },
  });
}

async function createNativeMission(hive: FakeHive): Promise<{
  readonly runtime: WorkUnitRuntime;
  readonly missionPk: string;
}> {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  openedDatabases.push(db);
  const runtime = await setupWorkUnitRuntime(db, {
    projectID: PROJECT,
    host: { hostInstanceId: "completion-duration", hostname: "test-host", pid: 1 },
    effectPorts: fakeHivePorts(hive),
  });
  const mission = await createMission(db, {
    project: PROJECT,
    sessionId: SESSION,
    missionId: `work-${SESSION}`,
    allowNonCanonicalId: true,
    mode: "dev",
    budgetPolicy: { total: 3, perCellIterations: 3, workerShare: null, version: 1 },
  });
  return { runtime, missionPk: mission.id };
}

interface NativeProject {
  readonly path: string;
  readonly cleanup: () => Promise<void>;
}

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(
    ["git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
}

/** Temp git repo whose single doc file is modified after the initial commit. */
async function createNativeProject(): Promise<NativeProject> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "swarmx-duration-")));
  Bun.spawnSync(["mkdir", "-p", join(path, "docs")]);
  await writeFile(join(path, "docs/guide.md"), "# Guide\n");
  git(path, "init", "-q");
  git(path, "add", ".");
  git(path, "commit", "-q", "-m", "init");
  await writeFile(join(path, "docs/guide.md"), "# Guide v2\n");
  return { path, cleanup: () => rm(path, { recursive: true, force: true }) };
}

function fileDiff(file: string): string {
  return [`diff --git a/${file} b/${file}`, "@@ -1 +1 @@", "-old", "+new"].join("\n");
}

function scopedReviewPayload(files: readonly string[], diff: string): Record<string, unknown> {
  return {
    review_prompt: [
      "## Files Modified",
      ...files.map((file) => `- \`${file}\``),
      "",
      "## Code Changes",
      "```diff",
      diff,
      "```",
      "",
      "## Review Criteria",
    ].join("\n"),
    context: { files_touched: files },
  };
}

interface Rig {
  readonly tools: Map<string, FakeToolInfo>;
  readonly before: (payload: WorkerDispatchPayload) => Promise<void>;
  readonly after: (payload: WorkerDispatchPayload & { status: "completed"; result: unknown }) => Promise<void>;
  readonly bindWorkerSession: (sessionID: string, marker: CellMarker, parentSessionID?: string) => void;
}

interface WorkerDispatchPayload {
  tool: string;
  sessionID: string;
  agent: string;
  messageID: string;
  id: string;
  input: { agent: string; prompt: string };
}

function cellMarker(cellID: string, epicID = "epic-1"): string {
  return `<!-- swarmx:cell=${cellID}; epic=${epicID} -->`;
}

function workerDispatchPayload(cellID = "cell-a", id = "call-a"): WorkerDispatchPayload {
  return {
    tool: "subagent",
    sessionID: SESSION,
    agent: COORDINATOR,
    messageID: "msg-1",
    id,
    input: {
      agent: WORKER_AGENT,
      prompt: `Implement the assigned cell.\n\n${cellMarker(cellID)}`,
    },
  };
}

async function createRig(input: {
  readonly workUnit: WorkUnitRuntime;
  readonly projectPath: string;
  readonly hive: FakeHive;
}): Promise<Rig> {
  const ctx = createFakeContext({ agents: GATE_AGENTS, projectId: PROJECT, projectPath: input.projectPath });
  const workerCells = new Map<string, CellMarker>();
  const workerParents = new Map<string, string | null>();
  workerParents.set(WORKER_SESSION, SESSION);

  const plugin = createSwarmxPlugin({
    runtime: {
      runTool: async (name, args) => {
        if (name === "swarm_review") {
          const files = (args.files_touched as string[]) ?? [];
          return scopedReviewPayload(files, fileDiff(files[0]!));
        }
        if (name === "swarm_complete") {
          input.hive.set(String(args.bead_id), {
            status: "closed",
            completion_operation_id: String(args.operation_id),
          });
          return { success: true };
        }
        if (name === "swarm_review_feedback") return { success: true };
        if (name === "hive_cells") {
          const id = typeof args.id === "string" ? args.id : undefined;
          if (id !== undefined) return [{ id, ...(input.hive.get(id) ?? { status: "in_progress" }) }];
          return [...input.hive.entries()].map(([cellID, cell]) => ({ id: cellID, ...cell }));
        }
        return { ok: true };
      },
      resolveWorkerCell: async (sessionID) => workerCells.get(sessionID),
      resolveWorkerParentSession: async (sessionID) => workerParents.get(sessionID),
      workUnit: input.workUnit,
    },
  });
  await plugin.setup(ctx as unknown as Plugin.Context);

  const transform = ctx.captures.toolTransforms[0];
  if (transform === undefined) throw new Error("the plugin registered no tool transform");
  const editor = ctx.createEditor();
  transform(editor);
  const tools = new Map(editor.list().map((tool) => [tool.name, tool]));

  const beforeHook = ctx.captures.toolHooks.get("execute.before")?.[0];
  const afterHook = ctx.captures.toolHooks.get("execute.after")?.[0];
  if (beforeHook === undefined || afterHook === undefined) throw new Error("the plugin registered no tool hooks");

  return {
    tools,
    before: async (payload) => {
      await beforeHook(payload as never);
    },
    after: async (payload) => {
      await afterHook(payload as never);
    },
    bindWorkerSession: (sessionID, marker, parentSessionID) => {
      workerCells.set(sessionID, marker);
      if (parentSessionID !== undefined) workerParents.set(sessionID, parentSessionID);
    },
  };
}

const coordinatorActor: MissionActor = { kind: "coordinator", sessionId: SESSION };

async function dispatchCell(
  rig: Rig,
  native: { readonly runtime: WorkUnitRuntime; readonly missionPk: string },
): Promise<void> {
  await native.runtime.commands.assignCell(coordinatorActor, {
    missionPk: native.missionPk,
    cellId: "cell-a",
    agent: WORKER_AGENT,
  });
  const payload = workerDispatchPayload();
  await saveCellSpec(native.runtime.db, {
    cellId: "cell-a",
    missionPk: native.missionPk,
    specKey: "cell-a",
    spec: { key: "cell-a", title: "cell-a", description: "Do cell-a.", files: [], depends_on: [], kind: "work" },
    renderedPrompt: (payload.input as { prompt: string }).prompt,
    waived: [],
    createdAt: 1,
  });
  await rig.before(payload);
  const marker = extractCellMarker(payload.input);
  await rig.after({ ...payload, status: "completed", result: { sessionID: WORKER_SESSION } });
  rig.bindWorkerSession(WORKER_SESSION, marker, SESSION);
}

function toolContext(agent = COORDINATOR, id = "call-local", sessionID = SESSION): {
  sessionID: string;
  agent: string;
  messageID: string;
  id: string;
} {
  return { sessionID, agent, messageID: "msg-local", id };
}

async function unitByName(
  native: { readonly runtime: WorkUnitRuntime; readonly missionPk: string },
  cellID: string,
) {
  const units = (await listUnits(native.runtime.db, native.missionPk)).filter((unit) => unit.cell_id === cellID);
  const unit = units[units.length - 1];
  if (unit === undefined) throw new Error(`no work unit for ${cellID}`);
  return unit;
}

async function readViolations(dir: string): Promise<Record<string, unknown>[]> {
  const contents = await Promise.all(
    (await readdir(dir)).map((file) => readFile(join(dir, file), "utf-8")),
  );
  return contents
    .flatMap((content) => content.split("\n"))
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event.event_type === "VIOLATION");
}

async function withSessionsDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const previous = process.env.SWARM_SESSIONS_DIR;
  const dir = await mkdtemp(join(tmpdir(), "swarmx-sessions-"));
  process.env.SWARM_SESSIONS_DIR = dir;
  try {
    return await run(dir);
  } finally {
    if (previous === undefined) delete process.env.SWARM_SESSIONS_DIR;
    else process.env.SWARM_SESSIONS_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

interface CompletionRig {
  readonly native: { readonly runtime: WorkUnitRuntime; readonly missionPk: string };
  readonly rig: Rig;
  readonly project: NativeProject;
  /** `created_at` captured before the completion is submitted. */
  readonly assignmentTime: number;
}

async function completionRig(): Promise<CompletionRig> {
  const hive: FakeHive = new Map();
  const native = await createNativeMission(hive);
  const project = await createNativeProject();
  const rig = await createRig({ workUnit: native.runtime, projectPath: project.path, hive });
  await dispatchCell(rig, native);
  const assignmentTime = (await unitByName(native, "cell-a")).created_at;
  return { native, rig, project, assignmentTime };
}

describe("completion duration derives from the work unit", () => {
  test("a completion without start_time uses the unit creation time", async () => {
    await withSessionsDir(async () => {
      const { native, rig, project, assignmentTime } = await completionRig();
      try {
        const result = await rig.tools.get("swarm_complete")?.execute(
          {
            project_key: project.path,
            agent_name: "swarm-worker",
            bead_id: "cell-a",
            summary: "Completed docs/guide.md.",
            files_touched: ["docs/guide.md"],
          },
          toolContext(WORKER_AGENT, "call-complete", WORKER_SESSION),
        );
        // The lenient path: no refusal, the completion still succeeds.
        expect(result?.output).toMatchObject({ status: "pending_review" });

        const submitted = await unitByName(native, "cell-a");
        const evidence = JSON.parse(submitted.evidence_json ?? "{}") as { startTime?: number };
        expect(evidence.startTime).toBe(assignmentTime);
        expect(evidence.startTime).toBe(submitted.created_at);
        // The submission clock is not the measurement.
        expect(evidence.startTime).toBeLessThan(Date.now() - 1);

        // Approving the doc-only evidence materialises the backend completion
        // effect: its start_time comes from the same evidence, so the backend
        // derives duration_ms from the assignment, not from the submission.
        await rig.tools.get("swarm_review")?.execute(
          { project_key: project.path, epic_id: "epic-1", task_id: "cell-a", files_touched: ["docs/guide.md"] },
          toolContext(COORDINATOR, "call-review"),
        );
        await rig.tools.get("swarm_review_feedback")?.execute(
          { project_key: project.path, task_id: "cell-a", worker_id: WORKER_AGENT, status: "approved", summary: "reviewed" },
          toolContext(COORDINATOR, "call-feedback"),
        );
        const effects = (await native.runtime.db.query(
          "SELECT kind, request_json FROM swarmx_effects WHERE unit_id = ? AND kind = 'backend_complete'",
          [submitted.id],
        )).rows as { kind: string; request_json: string }[];
        expect(effects).toHaveLength(1);
        expect(JSON.parse(effects[0]!.request_json)).toMatchObject({ start_time: assignmentTime });
      } finally {
        await project.cleanup();
      }
    });
  });

  test("a completion without start_time records no violation", async () => {
    await withSessionsDir(async (sessionsDir) => {
      const { native, rig, project } = await completionRig();
      try {
        const result = await rig.tools.get("swarm_complete")?.execute(
          {
            project_key: project.path,
            agent_name: "swarm-worker",
            bead_id: "cell-a",
            summary: "Completed docs/guide.md.",
            files_touched: ["docs/guide.md"],
          },
          toolContext(WORKER_AGENT, "call-complete-no-violation", WORKER_SESSION),
        );
        expect(result?.output).toMatchObject({ status: "pending_review" });
        const violations = await readViolations(sessionsDir);
        expect(violations).toEqual([]);
      } finally {
        await project.cleanup();
        await native.runtime.db.close?.();
      }
    });
  });
});
