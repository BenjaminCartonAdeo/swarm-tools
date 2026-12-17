/**
 * Deterministic scenario driver (Task 27).
 *
 * Every scenario runs the real catalogue tool handlers and the real dispatch
 * gate against an in-memory swarm database. No process is spawned and no model
 * is called: backend tools are served by a scripted fake CLI whose replies are
 * consumed in order.
 */
import type { Plugin } from "@opencode/plugin";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeContext } from "../helpers";
import { createSwarmxPlugin } from "../../src/index";
import { hiveFor } from "../../src/hive-access";
import { asProjectPath } from "../../src/project-path";
import { extractCellMarker } from "../../src/dispatch";
import { getMission } from "../../src/workunit/mission";
import { listCellSpecs } from "../../src/workunit/specs";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../../src/workunit/ports";
import { createInMemorySwarmMailLibSQL, type DatabaseAdapter } from "swarm-mail";

export type FakeReply = { stdout?: unknown; exit?: number };
export type FakeCliScript = Record<string, FakeReply | FakeReply[]>;

export interface Scenario {
  call(tool: string, input: unknown): Promise<unknown>;
  dispatch(args: { agent: string; description: string; prompt: string }): Promise<unknown>;
  workerSubmit(
    cellKey: string,
    evidence: {
      files_touched: string[];
      summary: string;
      verification?: Array<{ name: string; command: string; exit_code: number; output: string }>;
    },
  ): Promise<unknown>;
  toolCallsBeforeFirstDispatch(): number;
  cliCalls(): { tool: string; args: unknown }[];
}

export interface ScenarioOptions {
  cliScript?: FakeCliScript;
}

export interface ScenarioInternals {
  readonly db: DatabaseAdapter;
  readonly workUnit: WorkUnitRuntime;
  readonly projectID: string;
  readonly sessionID: string;
  readonly projectPath: string;
  missionPk(): Promise<string>;
}

const PROJECT_PATH = asProjectPath("/tmp/swarmx-scenario")!;
const PROJECT = "scenario-project";
const SESSION = "scenario-session";
const COORDINATOR = "swarm/swarm-coordinator";

const ROSTER = [
  { id: "build", name: "build", mode: "primary", hidden: false, permissions: [] },
  { id: COORDINATOR, name: "swarm-coordinator", mode: "primary", hidden: false, permissions: [] },
  { id: "swarm-worker", name: "swarm-worker", mode: "subagent", hidden: false, permissions: [] },
  {
    id: "swarm-researcher",
    name: "swarm-researcher",
    mode: "subagent",
    hidden: false,
    permissions: [],
  },
] as const;

const internals = new WeakMap<Scenario, ScenarioInternals>();
let scenarioSeq = 0;

/** Test-only access to the in-memory database behind a scenario. */
export function scenarioInternals(scenario: Scenario): ScenarioInternals {
  const found = internals.get(scenario);
  if (found === undefined) throw new Error("unknown scenario");
  return found;
}

/** Unwraps `{output, content}` tool results to their `output` payload. */
export function scenarioOutput<T = Record<string, unknown>>(result: unknown): T {
  const record = result as { output?: unknown } | undefined;
  return (record?.output ?? result) as T;
}

/** The frozen rendered prompt stored for a mission cell. */
export async function cellPrompt(scenario: Scenario, cellId: string): Promise<string> {
  const internals = scenarioInternals(scenario);
  const specs = await listCellSpecs(internals.db, await internals.missionPk());
  const spec = specs.find((row) => row.cellId === cellId);
  if (spec === undefined) throw new Error(`no rendered prompt for cell ${cellId}`);
  return spec.renderedPrompt;
}

function scriptReader(script: FakeCliScript) {
  const cursors = new Map<string, number>();
  return (tool: string): FakeReply | undefined => {
    const entry = script[tool];
    if (entry === undefined) return undefined;
    const replies = Array.isArray(entry) ? entry : [entry];
    const index = cursors.get(tool) ?? 0;
    cursors.set(tool, index + 1);
    return replies[Math.min(index, replies.length - 1)];
  };
}

export async function createScenario(options: ScenarioOptions = {}): Promise<Scenario> {
  const swarmMail = await createInMemorySwarmMailLibSQL(`scenario-${scenarioSeq++}`);
  const db: DatabaseAdapter = await swarmMail.getDatabase();
  mkdirSync(join(PROJECT_PATH, "src"), { recursive: true });
  writeFileSync(join(PROJECT_PATH, "src/api.ts"), "export const api = true;\n");
  await hiveFor(db, PROJECT_PATH).runMigrations(PROJECT_PATH);
  const workUnit = await setupWorkUnitRuntime(db, {
    projectID: PROJECT,
    host: { hostInstanceId: "scenario", hostname: "scenario-host", pid: 1 },
  });

  const cliCalls: { tool: string; args: unknown }[] = [];
  const nextReply = scriptReader(options.cliScript ?? {});
  const workerCells = new Map<string, ReturnType<typeof extractCellMarker>>();
  const workerParents = new Map<string, string>();

  const ctx = createFakeContext({ projectId: PROJECT, projectPath: PROJECT_PATH, agents: [...ROSTER] });

  const plugin = createSwarmxPlugin({
    runtime: {
      workUnit,
      async runTool(name, args) {
        cliCalls.push({ tool: name, args });
        if (name === "swarm_complete") {
          const projectKey = typeof args.project_key === "string" ? asProjectPath(args.project_key) : undefined;
          const cellId = typeof args.bead_id === "string" ? args.bead_id : undefined;
          const operationId = typeof args.operation_id === "string" ? args.operation_id : undefined;
          if (projectKey !== undefined && cellId !== undefined && operationId !== undefined) {
            await hiveFor(db, projectKey).closeCell(projectKey, cellId, "completed", {
              completion_operation_id: operationId,
            });
          }
        }
        const reply = nextReply(name);
        if (reply?.exit !== undefined && reply.exit !== 0) {
          throw new Error(`fake cli ${name} exited ${reply.exit}`);
        }
        return reply?.stdout ?? { ok: true };
      },
      resolveWorkerCell: async (sessionID) => workerCells.get(sessionID),
      resolveWorkerParentSession: async (sessionID) => workerParents.get(sessionID),
    },
  });
  await plugin.setup(ctx as unknown as Plugin.Context);

  const transform = ctx.captures.toolTransforms[0];
  if (transform === undefined) throw new Error("the plugin registered no tool transform");
  const editor = ctx.createEditor();
  transform(editor);
  const tools = new Map(editor.list().map((definition) => [definition.name, definition]));
  const beforeHook = ctx.captures.toolHooks.get("execute.before")?.[0];

  const toolContext = (sessionID: string, agent: string, id: string) => ({
    sessionID,
    agent,
    messageID: "message-1",
    id,
  });

  const invoke = async (
    tool: string,
    input: unknown,
    context: { readonly sessionID: string; readonly agent: string; readonly id: string },
  ): Promise<unknown> => {
    const definition = tools.get(tool);
    if (definition === undefined) throw new Error(`tool not registered: ${tool}`);
    return definition.execute(input, toolContext(context.sessionID, context.agent, context.id));
  };

  let dispatches = 0;
  let callsBeforeFirstDispatch = 0;
  let totalCalls = 0;
  let dispatchSeq = 0;
  const cellAgents = new Map<string, { cellId: string; agent: string }>();
  const dispatchSessions = new Map<string, string>();

  const scenario: Scenario = {
    async call(tool, input) {
      totalCalls += 1;
      const output = await invoke(tool, input, {
        sessionID: SESSION,
        agent: COORDINATOR,
        id: `call-${totalCalls}`,
      });
      if (tool === "swarm_start_mission") recordCells(output, cellAgents);
      return output;
    },
    async dispatch(args) {
      totalCalls += 1;
      if (dispatches === 0) callsBeforeFirstDispatch = totalCalls;
      dispatches += 1;
      if (beforeHook === undefined) throw new Error("the dispatch gate hook is not registered");
      dispatchSeq += 1;
      const input: Record<string, unknown> = {
        agent: args.agent,
        description: args.description,
        prompt: args.prompt,
      };
      await beforeHook({
        tool: "subagent",
        sessionID: SESSION,
        agent: COORDINATOR,
        messageID: `dispatch-message-${dispatchSeq}`,
        id: `dispatch-${dispatchSeq}`,
        input,
      });
      const marker = extractCellMarker(input);
      const workerSession = `worker-${marker.cellID}`;
      workerCells.set(workerSession, marker);
      workerParents.set(workerSession, SESSION);
      dispatchSessions.set(marker.cellID, workerSession);
      return { ...input, marker };
    },
    async workerSubmit(cellKey, evidence) {
      const cell = cellAgents.get(cellKey);
      const cellId = cell?.cellId ?? (await resolveCellId(db, cellKey));
      const agent = cell?.agent ?? "swarm-worker";
      const workerSession = dispatchSessions.get(cellId) ?? `worker-${cellId}`;
      if (!workerCells.has(workerSession)) {
        throw new Error(`cell ${cellKey} was not dispatched before submission`);
      }
      return invoke(
        "swarm_complete",
        {
          bead_id: cellId,
          agent_name: agent,
          project_key: PROJECT_PATH,
          files_touched: evidence.files_touched,
          summary: evidence.summary,
          ...(evidence.verification === undefined ? {} : { verification: evidence.verification }),
        },
        { sessionID: workerSession, agent, id: `submit-${cellId}` },
      );
    },
    toolCallsBeforeFirstDispatch() {
      return callsBeforeFirstDispatch;
    },
    cliCalls() {
      return [...cliCalls];
    },
  };

  internals.set(scenario, {
    db,
    workUnit,
    projectID: PROJECT,
    sessionID: SESSION,
    projectPath: PROJECT_PATH,
    async missionPk() {
      const mission = await getMission(db, PROJECT, SESSION);
      if (mission === null) throw new Error("scenario mission not created");
      return mission.id;
    },
  });

  return scenario;
}

function recordCells(
  output: unknown,
  into: Map<string, { cellId: string; agent: string }>,
): void {
  const record = output as { output?: unknown } | undefined;
  const payload = (record?.output ?? output) as
    | { cells?: Array<{ key?: unknown; cell_id?: unknown; agent?: unknown }> }
    | undefined;
  for (const cell of payload?.cells ?? []) {
    if (
      typeof cell.key === "string" &&
      typeof cell.cell_id === "string" &&
      typeof cell.agent === "string"
    ) {
      into.set(cell.key, { cellId: cell.cell_id, agent: cell.agent });
    }
  }
}

async function resolveCellId(db: DatabaseAdapter, key: string): Promise<string> {
  const hive = hiveFor(db, PROJECT_PATH);
  const epics = await hive.queryCells(PROJECT_PATH, { type: "epic" });
  for (const epic of epics) {
    const children = await hive.queryCells(PROJECT_PATH, { parent_id: epic.id });
    const match = children.find(
      (child) => child.id === key || child.title.toLowerCase().replace(/\s+/g, "-") === key,
    );
    if (match !== undefined) return match.id;
  }
  return key;
}
