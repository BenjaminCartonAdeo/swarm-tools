/**
 * Ordering tests for the split proxied-tool executor (Task 4, Review Focus 3).
 *
 * The executor is a chain of refusals. A happy path cannot pin their order, so
 * each test overlaps two violations and asserts which one wins, plus the
 * argument rewrites that must survive the split.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";

import { findToolSpec } from "../src/catalog";
import { setupWorkUnitRuntime } from "../src/index";
import { executeSpec, type LocalDispatcher } from "../src/tools/proxy";
import { createMission } from "../src/workunit/mission";
import {
  LocalToolError,
  UnsupportedToolError,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolSpec,
} from "../src/types";

const PROJECT = "adeo";
const SESSION = "ses-1";

interface RecordedCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

type Rig = SwarmxRuntime & { readonly calls: RecordedCall[] };

const openedDatabases: DatabaseAdapter[] = [];

afterEach(async () => {
  for (const db of openedDatabases.splice(0)) await db.close?.();
});

function createRuntime(overrides: Partial<SwarmxRuntime> = {}): Rig {
  const calls: RecordedCall[] = [];
  return {
    runTool: async (name, args) => {
      calls.push({ name, args });
      return { ok: true };
    },
    calls,
    ...overrides,
  };
}

function specOf(name: string): ToolSpec {
  const spec = findToolSpec(name);
  if (spec === undefined) throw new Error(`missing catalogue spec: ${name}`);
  return spec;
}

function context(overrides: Partial<ToolExecuteContextLike> = {}): ToolExecuteContextLike {
  return { sessionID: SESSION, agent: "build", messageID: "msg-1", id: "call-1", ...overrides };
}

const failLocal: LocalDispatcher = async () => {
  throw new Error("the local dispatcher must not run for a guarded or backend tool");
};

const allowPermission = async (): Promise<void> => undefined;

describe("executeSpec refusal order", () => {
  test("a deprecated spec throws before the permission assertion", async () => {
    const runtime = createRuntime();
    let permissionCalls = 0;

    const error = await executeSpec(
      specOf("swarm_get_strategy_insights"),
      runtime,
      {},
      context(),
      async () => {
        permissionCalls += 1;
      },
      failLocal,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UnsupportedToolError);
    expect(permissionCalls).toBe(0);
    expect(runtime.calls).toHaveLength(0);
  });

  test("a missing call context throws before the permission assertion", async () => {
    const runtime = createRuntime();
    let permissionCalls = 0;

    const error = await executeSpec(
      specOf("hive_ready"),
      runtime,
      {},
      { sessionID: SESSION, agent: "build", id: "call-1" },
      async () => {
        permissionCalls += 1;
      },
      failLocal,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(LocalToolError);
    expect((error as LocalToolError).message).toContain("V2 tool permission context is incomplete");
    expect(permissionCalls).toBe(0);
    expect(runtime.calls).toHaveLength(0);
  });

  test("a coordinator-only tool called by a worker throws before any backend run", async () => {
    const runtime = createRuntime({
      listAgents: async () => [
        { id: "swarm/swarm-worker", name: "swarm-worker", mode: "subagent", hidden: false },
      ],
    });

    const error = await executeSpec(
      specOf("hive_sync"),
      runtime,
      {},
      context({ agent: "swarm/swarm-worker" }),
      allowPermission,
      failLocal,
    ).catch((caught: unknown) => caught);

    expect((error as Error).message).toContain("only the canonical swarm coordinator may use this tool");
    expect(runtime.calls).toHaveLength(0);
  });

  test("swarm_complete rejects a forbidden override before scope binding and file validation", async () => {
    const runtime = createRuntime();

    const error = await executeSpec(
      specOf("swarm_complete"),
      runtime,
      {
        // If validateProjectFiles ran first, this key would raise a different refusal.
        project_key: "/definitely/not/the/active/project",
        agent_name: "swarm-worker",
        bead_id: "cell-a",
        summary: "Completed the assigned work.",
        start_time: 1,
        skip_review: true,
      },
      context({ agent: "swarm/swarm-worker" }),
      allowPermission,
      failLocal,
    ).catch((caught: unknown) => caught);

    expect((error as Error).message).toContain("swarmx never allows review or verification bypasses");
    expect(runtime.calls).toHaveLength(0);
  });
});

describe("executeSpec argument rewrites", () => {
  test("swarmmail_init still rewrites the args to the caller's canonical identity", async () => {
    const projectPath = await realpath(process.cwd());
    const runtime = createRuntime({
      projectPath,
      listAgents: async () => [{ id: "build", name: "build", mode: "primary", hidden: false }],
    });

    const result = await executeSpec(
      specOf("swarmmail_init"),
      runtime,
      { project_path: projectPath, agent_name: "BUILD", task_description: "normalized" },
      context(),
      allowPermission,
      failLocal,
    );

    expect(result.output).toEqual({ ok: true });
    expect(runtime.calls).toEqual([
      {
        name: "swarmmail_init",
        args: { project_path: projectPath, agent_name: "build", task_description: "normalized" },
      },
    ]);
  });

  test("hive_sync against an OPEN mission still forces push: false", async () => {
    const db = await createLibSQLAdapter({ url: ":memory:" });
    openedDatabases.push(db);
    const workUnit = await setupWorkUnitRuntime(db, {
      projectID: PROJECT,
      host: { hostInstanceId: "proxy-rules", hostname: "test-host", pid: 1 },
    });
    await createMission(db, {
      project: PROJECT,
      sessionId: SESSION,
      missionId: "work-proxy-rules",
      allowNonCanonicalId: true,
      mode: "dev",
      budgetPolicy: { total: 3, perCellIterations: 3, workerShare: null, version: 1 },
    });
    const runtime = createRuntime({
      projectID: PROJECT,
      workUnit,
      listAgents: async () => [
        { id: "swarm/swarm-coordinator", name: "swarm-coordinator", mode: "primary", hidden: false },
      ],
    });

    await executeSpec(
      specOf("hive_sync"),
      runtime,
      {},
      context({ agent: "swarm/swarm-coordinator" }),
      allowPermission,
      failLocal,
    );

    expect(runtime.calls).toEqual([{ name: "hive_sync", args: { push: false } }]);
  });
});
