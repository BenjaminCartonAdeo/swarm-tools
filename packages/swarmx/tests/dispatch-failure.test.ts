/**
 * Pins the dispatch settlement semantics: the idle-failure predicate used by
 * `settleAfter`, failure reason extraction and environment classification.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";

import {
  environmentName,
  failureReason,
  settleAfter,
  type DispatchAfterEvent,
} from "../src/dispatch";
import type { LegacyMissionStateStore } from "../src/state";
import { createMission } from "../src/workunit/mission";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/workunit/ports";

const PROJECT = "proj";
const SESSION = "ses-1";
const COORDINATOR = "swarm/swarm-coordinator";
const WORKER = "swarm/swarm-worker";
const BUDGET = { total: 10, perCellIterations: 3, workerShare: null, version: 1 as const };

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
    missionId: "m",
    allowNonCanonicalId: true,
    mode: "dev",
    budgetPolicy: BUDGET,
  });
  return { db, workUnit, store: { projectID: PROJECT } as unknown as LegacyMissionStateStore, missionPk: mission.id };
}

async function seedUnit(
  rig: Rig,
  options: { state?: string; workerAgent?: string | null } = {},
): Promise<{ id: string; callId: string }> {
  const id = `unit-${counter++}`;
  const callId = `call-${counter++}`;
  await rig.db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, worker_agent,
        budget_charge, dispatch_token, retry_of, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, 1, ?, 1, ?, 1, ?, NULL, 1, 1)`,
    [
      id,
      PROJECT,
      rig.missionPk,
      callId,
      `idem-${id}`,
      options.state ?? "RESERVED",
      options.workerAgent === undefined ? WORKER : options.workerAgent,
      `tok-${id}`,
    ],
  );
  return { id, callId };
}

type SettleOverrides = Partial<Pick<DispatchAfterEvent, "tool" | "projectID" | "sessionID" | "id">>;

async function settleCompleted(
  rig: Rig,
  callId: string,
  result: unknown,
  overrides: SettleOverrides = {},
): Promise<void> {
  await settleAfter(
    rig.store,
    {
      tool: "subagent",
      sessionID: SESSION,
      agent: COORDINATOR,
      messageID: "msg-1",
      id: callId,
      status: "completed",
      result,
      ...overrides,
    },
    rig.workUnit,
  );
}

async function settleError(
  rig: Rig,
  callId: string,
  error: unknown,
  overrides: SettleOverrides = {},
): Promise<void> {
  await settleAfter(
    rig.store,
    {
      tool: "subagent",
      sessionID: SESSION,
      agent: COORDINATOR,
      messageID: "msg-1",
      id: callId,
      status: "error",
      error,
      ...overrides,
    },
    rig.workUnit,
  );
}

interface UnitRow {
  state: string;
  reason: string | null;
  error_json: string | null;
  worker_session: string | null;
}

async function unitRow(rig: Rig, id: string): Promise<UnitRow> {
  const result = await rig.db.query<UnitRow>(
    "SELECT state, reason, error_json, worker_session FROM swarmx_work_units WHERE id = ?",
    [id],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error(`missing unit ${id}`);
  return row;
}

function parsedError(row: UnitRow): Record<string, unknown> {
  return JSON.parse(row.error_json ?? "{}") as Record<string, unknown>;
}

describe("failureReason", () => {
  test("keeps a non-empty string bounded to 500 characters", () => {
    expect(failureReason("  boom  ")).toBe("  boom  ");
    expect(failureReason("x".repeat(600))).toHaveLength(500);
  });

  test("uses the Error message, even when empty", () => {
    expect(failureReason(new Error("exploded"))).toBe("exploded");
    expect(failureReason(new Error(""))).toBe("");
  });

  test("reads message, then error, then reason from a record", () => {
    expect(failureReason({ message: "m", error: "e", reason: "r" })).toBe("m");
    expect(failureReason({ message: "  ", error: "e", reason: "r" })).toBe("e");
    expect(failureReason({ error: "", reason: "r" })).toBe("r");
    expect(failureReason({ reason: "y".repeat(600) })).toHaveLength(500);
  });

  test("falls back to 'dispatch failed'", () => {
    expect(failureReason("")).toBe("dispatch failed");
    expect(failureReason("   ")).toBe("dispatch failed");
    expect(failureReason({})).toBe("dispatch failed");
    expect(failureReason(null)).toBe("dispatch failed");
    expect(failureReason(42)).toBe("dispatch failed");
  });
});

describe("environmentName", () => {
  test.each([
    [new Error("Artifactory returned HTTP 401"), "artifactory"],
    ["JDK 21 required for the maven profile", "maven-jdk21"],
    ["MCP server is down", "mcp"],
    ["endpoint retired by upstream", "endpoint"],
    ["unrelated failure", "environment"],
    [{ detail: "maven" }, "maven-jdk21"],
    [null, "environment"],
  ] as const)("%s", (source, expected) => {
    expect(environmentName(source)).toBe(expected);
  });
});

describe("dispatch idle-failure predicate", () => {
  test.each([
    ["structured idle failure", { idle_outcome: "failed", content: [] }, "FAILED"],
    ["nested result", { result: { idle_outcome: "failed", content: [] } }, "FAILED"],
    ["nullish idle outcome key", { idleOutcome: "failed", content: [] }, "FAILED"],
    ["type marker", { type: "idle_outcome", outcome: "failed", content: [] }, "FAILED"],
    ["kind marker with blank string content", { kind: "idle_outcome", outcome: "failed", content: "  " }, "FAILED"],
    ["unquoted serialized", "idle_outcome: failed, content: []", "FAILED"],
    [
      "depth 4",
      { result: { result: { result: { result: { idle_outcome: "failed", content: [] } } } } },
      "FAILED",
    ],
    [
      "beyond depth 4",
      { result: { result: { result: { result: { result: { idle_outcome: "failed", content: [] } } } } } },
      "RESERVED",
    ],
    // Dispatch-only differences from the failure-class predicate:
    ["bare failed outcome is not an idle marker", { outcome: "failed", content: [] }, "RESERVED"],
    ["cause is not traversed", { cause: { idle_outcome: "failed", content: [] } }, "RESERVED"],
    ["quoted JSON serialized does not match", '{"idle_outcome":"failed","content":[]}', "RESERVED"],
    ["non-empty array content", { idle_outcome: "failed", content: ["x"] }, "RESERVED"],
    ["non-empty string content", { idle_outcome: "failed", content: "x" }, "RESERVED"],
    ["missing content field", { idle_outcome: "failed" }, "RESERVED"],
    ["non-failed idle outcome", { idle_outcome: "completed", content: [] }, "RESERVED"],
  ] as const)("%s", async (_label, result, expectedState) => {
    const rig = await createRig();
    const { id, callId } = await seedUnit(rig);
    await settleCompleted(rig, callId, result);
    const row = await unitRow(rig, id);
    expect(row.state).toBe(expectedState);
    if (expectedState === "FAILED") {
      expect(row.reason).toBe("idle_outcome=failed: content is empty");
      expect(parsedError(row).failure_class).toBe("transient");
    }
  });

  test("a BOUND unit also fails on idle failure", async () => {
    const rig = await createRig();
    const { id, callId } = await seedUnit(rig, { state: "BOUND" });
    await settleCompleted(rig, callId, { idle_outcome: "failed", content: [] });
    expect((await unitRow(rig, id)).state).toBe("FAILED");
  });

  test("a terminal unit is left untouched", async () => {
    const rig = await createRig();
    const { id, callId } = await seedUnit(rig, { state: "DONE" });
    await settleCompleted(rig, callId, { idle_outcome: "failed", content: [] });
    expect((await unitRow(rig, id)).state).toBe("DONE");
  });
});

describe("dispatch settlement paths", () => {
  test("completed result binds the worker session", async () => {
    const rig = await createRig();
    const { id, callId } = await seedUnit(rig);
    await settleCompleted(rig, callId, { sessionID: "ses-worker" });
    const row = await unitRow(rig, id);
    expect(row.state).toBe("BOUND");
    expect(row.worker_session).toBe("ses-worker");
  });

  test("completed result without a child session leaves the unit reserved", async () => {
    const rig = await createRig();
    const { id, callId } = await seedUnit(rig);
    await settleCompleted(rig, callId, { ok: true });
    expect((await unitRow(rig, id)).state).toBe("RESERVED");
  });

  test("completed result without a worker agent leaves the unit reserved", async () => {
    const rig = await createRig();
    const { id, callId } = await seedUnit(rig, { workerAgent: null });
    await settleCompleted(rig, callId, { sessionID: "ses-worker" });
    expect((await unitRow(rig, id)).state).toBe("RESERVED");
  });

  test.each([
    [new Error("Artifactory returned HTTP 401"), "environment_blocked", "artifactory"],
    [new Error("MCP server is down (connection refused)"), "environment_blocked", "mcp"],
    [new Error("JDK 21 requis pour le profil maven"), "environment_blocked", "maven-jdk21"],
    [new Error("endpoint retiré par le fournisseur"), "environment_blocked", "endpoint"],
    [new Error("prompt_mismatch refused"), "contract", undefined],
    [new Error("provider.go-active HTTP 429"), "transient", undefined],
    [new Error("unexpected parser crash"), "terminal", undefined],
  ] as const)("error path classifies %s", async (error, failureClass, environment) => {
    const rig = await createRig();
    const { id, callId } = await seedUnit(rig);
    await settleError(rig, callId, error);
    const row = await unitRow(rig, id);
    expect(row.state).toBe("FAILED");
    expect(row.reason).toBe(error.message);
    const details = parsedError(row);
    expect(details.failure_class).toBe(failureClass);
    expect(details.environment).toBe(environment);
  });

  test("error path uses the record failure reason", async () => {
    const rig = await createRig();
    const { id, callId } = await seedUnit(rig);
    await settleError(rig, callId, { message: "  ", error: "provider.go-active HTTP 429" });
    const row = await unitRow(rig, id);
    expect(row.state).toBe("FAILED");
    expect(row.reason).toBe("provider.go-active HTTP 429");
    expect(parsedError(row).failure_class).toBe("transient");
  });

  test("non-dispatch tools are ignored", async () => {
    const rig = await createRig();
    const { id, callId } = await seedUnit(rig);
    await settleCompleted(rig, callId, { idle_outcome: "failed", content: [] }, { tool: "bash" });
    expect((await unitRow(rig, id)).state).toBe("RESERVED");
  });

  test("unknown calls are ignored", async () => {
    const rig = await createRig();
    const { id } = await seedUnit(rig);
    await settleCompleted(rig, "call-unknown", { idle_outcome: "failed", content: [] });
    expect((await unitRow(rig, id)).state).toBe("RESERVED");
  });

  test("settlement swallows WorkUnit store failures", async () => {
    const rig = await createRig();
    const { callId } = await seedUnit(rig);
    const broken = {
      ...rig.workUnit,
      store: {
        ...rig.workUnit.store,
        load: async () => {
          throw new Error("boom");
        },
      },
    } as unknown as WorkUnitRuntime;
    await expect(
      settleAfter(
        rig.store,
        {
          tool: "subagent",
          sessionID: SESSION,
          agent: COORDINATOR,
          messageID: "msg-1",
          id: callId,
          status: "completed",
          result: { ok: true },
        },
        broken,
      ),
    ).resolves.toBeUndefined();
  });
});
