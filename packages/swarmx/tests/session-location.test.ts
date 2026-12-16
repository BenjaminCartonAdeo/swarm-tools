import { describe, expect, test } from "bun:test";

import { findToolSpec } from "../src/catalog";
import { executeSpec } from "../src/tools/proxy";
import { syncRuntimeProjectPath } from "../src/tools/runtime";
import type { SwarmxRuntime } from "../src/types";

describe("syncRuntimeProjectPath", () => {
  test("adopts the session's active worktree directory and keeps the fallback on unknown sessions", async () => {
    const runtime: SwarmxRuntime = {
      runTool: async () => undefined,
      projectPath: "/repo",
      resolveProjectPath: async (sessionID) => (sessionID === "ses-moved" ? "/repo-wt" : undefined),
    };

    await syncRuntimeProjectPath(runtime, "ses-moved");
    expect(runtime.projectPath).toBe("/repo-wt");

    await syncRuntimeProjectPath(runtime, "ses-unknown");
    expect(runtime.projectPath).toBe("/repo-wt");

    runtime.resolveProjectPath = async () => "   ";
    await syncRuntimeProjectPath(runtime, "ses-blank");
    expect(runtime.projectPath).toBe("/repo-wt");
  });

  test("is a no-op when no resolver is wired", async () => {
    const runtime: SwarmxRuntime = { runTool: async () => undefined, projectPath: "/repo" };
    await syncRuntimeProjectPath(runtime, "ses-moved");
    expect(runtime.projectPath).toBe("/repo");
  });

  test("refreshes projectPath before a catalogued local tool runs", async () => {
    const runtime: SwarmxRuntime = {
      runTool: async () => undefined,
      projectPath: "/repo",
      resolveProjectPath: async () => "/repo-wt",
      listAgents: async () => [{ id: "worker-api", name: "worker-api", mode: "subagent", hidden: false }],
    };
    const spec = findToolSpec("swarm_roster");
    if (spec === undefined) throw new Error("swarm_roster spec missing");
    let localCalled = false;
    const result = await executeSpec(
      spec,
      runtime,
      {},
      { sessionID: "ses-moved", agent: "swarm/swarm-coordinator", messageID: "msg", id: "call" },
      async () => undefined,
      async () => {
        localCalled = true;
        return { output: { ok: runtime.projectPath } };
      },
    );
    expect(localCalled).toBe(true);
    expect(runtime.projectPath).toBe("/repo-wt");
    expect(result.output).toEqual({ ok: "/repo-wt" });
  });
});
