/**
 * `swarm_worker_result` (broker-mode completion) end-to-end-ish tests.
 *
 * A broker worker lacks swarm tools: the coordinator records the returned
 * result as completion evidence, moving the BOUND unit to SUBMITTED so the
 * normal scoped review flow can proceed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpath, rm } from "node:fs/promises";

import { createInMemorySwarmMailLibSQL } from "swarm-mail";

import { registerTools } from "../src/catalog";
import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import type { SessionEvent } from "../src/session-events";
import type { CellSpec } from "../src/start/types";
import type { SwarmxRuntime, ToolContextLike } from "../src/types";
import { createMission } from "../src/workunit/mission";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/workunit/ports";
import { getWorkUnit } from "../src/workunit/store";
import { saveCellSpec } from "../src/workunit/specs";
import { createFakeContext, type FakeAgentInfo, type FakeToolInfo } from "./helpers";

const PROJECT = "project-broker";
const SESSION = "session-broker-coordinator";
const WORKER_SESSION = "session-broker-worker";
const WORKER_AGENT = "development/java-pro";
const EPIC_ID = "epic-broker";

const PROJECT_PATH = asProjectPath(mkdtempSync(join(tmpdir(), "swarmx-broker-")))!;

const AGENTS: readonly FakeAgentInfo[] = [
  {
    id: "build",
    name: "build",
    description: "Primary coordinator",
    mode: "primary",
    hidden: false,
    permissions: [],
  },
  {
    id: WORKER_AGENT,
    name: "java-pro",
    description: "Java specialist without swarm tools",
    mode: "subagent",
    hidden: false,
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "allow" },
    ],
  },
  {
    id: "helper",
    name: "helper",
    description: "Permissive subagent caller",
    mode: "subagent",
    hidden: false,
    permissions: [],
  },
];

type InMemorySwarmMail = Awaited<ReturnType<typeof createInMemorySwarmMailLibSQL>>;

let swarmMail: InMemorySwarmMail;
let db: Awaited<ReturnType<InMemorySwarmMail["getDatabase"]>>;
let workUnit: WorkUnitRuntime;
let missionPk = "";
let missionId = "";
let callCounter = 0;
let tool: FakeToolInfo;
const events: SessionEvent[] = [];

function runtime(): SwarmxRuntime {
  const ctx = createFakeContext({ agents: AGENTS, projectId: PROJECT, projectPath: PROJECT_PATH });
  return {
    runTool: async () => ({}),
    listAgents: () => ctx.agent.list(),
    projectID: PROJECT,
    projectPath: PROJECT_PATH,
    sessionID: SESSION,
    sessionEvents: (event) => events.push(event),
    workUnit,
  };
}

const COORDINATOR = { sessionID: SESSION, agent: "build", messageID: "msg", id: "call" } as const;

async function seedBoundUnit(cellId: string, agent = WORKER_AGENT): Promise<string> {
  callCounter += 1;
  const callId = `call-${callCounter}`;
  const reserved = await workUnit.commands.reserve(
    { kind: "coordinator", sessionId: SESSION },
    {
      project: PROJECT,
      missionId,
      workerAgent: agent,
      callId,
      dispatchToken: `token-${callId}`,
      cellId,
      budgetCharge: 1,
      idemKey: callId,
      attemptNo: 1,
    },
  );
  const bound = await workUnit.commands.bindWorker(
    { kind: "coordinator", sessionId: SESSION },
    {
      unitId: reserved.id,
      unitFence: reserved.fence,
      workerSessionId: WORKER_SESSION,
      workerAgent: agent,
    },
  );
  return bound.id;
}

function specFor(cellId: string, files: string[]): CellSpec {
  return {
    key: cellId,
    title: `Work on ${cellId}`,
    description: "Implement the change.",
    files,
    depends_on: [],
    kind: "work",
    agent: WORKER_AGENT,
  };
}

beforeAll(async () => {
  swarmMail = await createInMemorySwarmMailLibSQL("broker-worker-result");
  db = await swarmMail.getDatabase();
  await hiveFor(db, PROJECT_PATH).runMigrations(PROJECT_PATH);
  workUnit = await setupWorkUnitRuntime(db);
  const mission = await createMission(db, {
    project: PROJECT,
    sessionId: SESSION,
    epicId: EPIC_ID,
    mode: "dev",
    budgetPolicy: { total: 100, perCellIterations: 5, workerShare: null, version: 1 },
  });
  missionPk = mission.id;
  missionId = mission.mission_id;

  const ctx = createFakeContext({ agents: AGENTS, projectId: PROJECT, projectPath: PROJECT_PATH });
  await registerTools(ctx as unknown as ToolContextLike, runtime());
  const editor = ctx.createEditor();
  ctx.captures.toolTransforms[0]?.(editor);
  const registered = editor.get("swarm_worker_result");
  if (registered === undefined) throw new Error("missing swarm_worker_result tool");
  tool = registered;
});

afterAll(async () => {
  await rm(PROJECT_PATH, { recursive: true, force: true });
  await swarmMail.close();
});

async function callToolInput(input: Record<string, unknown>, context: unknown = COORDINATOR) {
  const result = await tool.execute(input, context);
  return result.output as Record<string, unknown>;
}

describe("swarm_worker_result", () => {
  test("records a broker result on a BOUND unit and moves it to SUBMITTED", async () => {
    const cellId = "cell-explicit";
    const unitId = await seedBoundUnit(cellId);
    const startTime = 1_700_000_000_000;
    const output = await callToolInput({
      bead_id: cellId,
      summary: "Added the handler and its tests.",
      files_touched: ["src/handler.ts", "tests/handler.test.ts"],
      result: "Final broker response text",
      verification: [
        { name: "tests", command: "bun test tests/handler.test.ts", exit_code: 0, output: "4 pass" },
      ],
      start_time: startTime,
    });

    expect(output.success).toBe(true);
    expect(output.status).toBe("pending_review");
    expect(output.bead_id).toBe(cellId);
    expect(output.files_touched).toEqual(["src/handler.ts", "tests/handler.test.ts"]);

    const captured = events.find((event) => event.decision_type === "worker_result_captured" && event.payload.cell_id === cellId);
    expect(captured).toBeDefined();
    expect(captured?.payload).toMatchObject({
      mission_id: missionId,
      cell_id: cellId,
      unit_id: unitId,
      worker_agent: WORKER_AGENT,
      files_touched: 2,
    });

    const unit = await getWorkUnit(db, unitId);
    expect(unit?.state).toBe("SUBMITTED");
    expect(unit?.mission_pk).toBe(missionPk);
    expect(unit?.completion_source).toBe("broker");
    const evidence = JSON.parse(unit?.evidence_json ?? "{}") as Record<string, unknown>;
    expect(evidence.filesTouched).toEqual(["src/handler.ts", "tests/handler.test.ts"]);
    expect(evidence.summary).toBe("Added the handler and its tests.");
    expect(evidence.startTime).toBe(startTime);
    expect(evidence.workerAgentName).toBe(WORKER_AGENT);
    expect(evidence.epicID).toBe(EPIC_ID);
    expect(evidence.projectPath).toBe(await realpath(PROJECT_PATH));
    expect(evidence.result).toBe("Final broker response text");
    const verification = evidence.verification as { recordedAt: number; passed: boolean };
    expect(verification.passed).toBe(true);
    expect(verification.recordedAt).toBe(startTime);

    // The ordinary review flow can proceed from SUBMITTED.
    const review = await workUnit.commands.beginReview(
      { kind: "coordinator", sessionId: SESSION },
      { unitId },
    );
    expect(review.state).toBe("IN_REVIEW");
  });

  test("defaults files to the cell spec and start_time to the unit assignment time", async () => {
    const cellId = "cell-spec-defaults";
    const spec = specFor(cellId, ["src/default.ts"]);
    await saveCellSpec(db, {
      cellId,
      missionPk,
      specKey: cellId,
      spec,
      renderedPrompt: "prompt",
      waived: [],
      createdAt: Date.now(),
    });
    const unitId = await seedBoundUnit(cellId);
    const bound = await getWorkUnit(db, unitId);

    const output = await callToolInput({
      bead_id: cellId,
      summary: "Used the cell spec files.",
    });

    expect(output.files_touched).toEqual(["src/default.ts"]);
    const unit = await getWorkUnit(db, unitId);
    expect(unit?.state).toBe("SUBMITTED");
    const evidence = JSON.parse(unit?.evidence_json ?? "{}") as Record<string, unknown>;
    expect(evidence.filesTouched).toEqual(["src/default.ts"]);
    expect(evidence.startTime).toBe(bound?.created_at);
  });

  test("replays an identical broker result idempotently", async () => {
    const cellId = "cell-idempotent";
    const unitId = await seedBoundUnit(cellId);
    const input = {
      bead_id: cellId,
      summary: "Idempotent broker summary.",
      files_touched: ["src/idem.ts"],
    };
    await callToolInput(input);
    const first = await getWorkUnit(db, unitId);

    const replay = await callToolInput(input);
    expect(replay.status).toBe("pending_review");
    const second = await getWorkUnit(db, unitId);
    expect(second?.state).toBe("SUBMITTED");
    expect(second?.fence).toBe(first?.fence);
    expect(second?.evidence_hash).toBe(first?.evidence_hash);
  });

  test("refuses a non-coordinator caller", async () => {
    const cellId = "cell-refuse-worker";
    await seedBoundUnit(cellId, WORKER_AGENT);
    await expect(
      callToolInput(
        { bead_id: cellId, summary: "Worker trying to self-report." },
        { sessionID: WORKER_SESSION, agent: "helper", messageID: "m", id: "c" },
      ),
    ).rejects.toThrow(/only the canonical swarm coordinator/);
  });

  test("refuses a blank summary and a cell without a bound unit", async () => {
    const cellId = "cell-refusals";
    await seedBoundUnit(cellId);
    await expect(
      callToolInput({ bead_id: cellId, summary: "   " }),
    ).rejects.toThrow(/summary must be a non-empty string/);
    await expect(
      callToolInput({ bead_id: "cell-missing", summary: "No unit here." }),
    ).rejects.toThrow(/no work unit exists/);
  });

  test("refuses when the unit has no bound worker session", async () => {
    const cellId = "cell-no-session";
    const unitId = await seedBoundUnit(cellId);
    await db.query("UPDATE swarmx_work_units SET worker_session = NULL WHERE id = ?", [unitId]);
    await expect(
      callToolInput({ bead_id: cellId, summary: "Orphan broker result.", result: "raw output" }),
    ).rejects.toThrow(/no bound worker session/);
    expect((await getWorkUnit(db, unitId))?.state).toBe("BOUND");
  });

  test("refuses a result with no provenance (no raw result, receipt, files or spec)", async () => {
    const cellId = "cell-no-provenance";
    await seedBoundUnit(cellId);
    await expect(
      callToolInput({ bead_id: cellId, summary: "Nothing to check the review against." }),
    ).rejects.toThrow(/requires the raw result, a verification receipt, or summary \+ files_touched/);
  });
});
