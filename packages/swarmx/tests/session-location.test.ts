import { describe, expect, test } from "bun:test";

import { findToolSpec } from "../src/catalog";
import { executeSpec } from "../src/tools/proxy";
import { syncWorkspace } from "../src/tools/runtime";
import type { SwarmxRuntime } from "../src/types";
import { createSessionWorkspaceScope, type WorkspaceIdentity } from "../src/workspace";

function identity(repoRoot: string): WorkspaceIdentity {
  return {
    repoIdentity: "0123456789abcdef",
    repoRoot,
    workspaceRoot: repoRoot,
    source: "filesystem",
    isPrimary: true,
  };
}

describe("syncWorkspace", () => {
  test("adopts the session's active worktree identity and keeps the fallback on unknown sessions", async () => {
    const scope = createSessionWorkspaceScope();
    const runtime: SwarmxRuntime = {
      runTool: async () => undefined,
      projectPath: "/repo",
      workspaceScope: scope,
      resolveWorkspace: async (sessionID) => (sessionID === "ses-moved" ? identity("/repo-wt") : undefined),
    };

    await scope.run("ses-moved", async () => {
      await syncWorkspace(runtime, "ses-moved");
      expect(scope.projectPath()).toBe("/repo-wt");
    });

    await scope.run("ses-unknown", async () => {
      await syncWorkspace(runtime, "ses-unknown");
      expect(scope.projectPath()).toBeUndefined();
    });
    // The setup fallback is read-only and never overwritten by another session.
    expect(runtime.projectPath).toBe("/repo");
  });

  test("is a no-op when no workspace resolver is wired", async () => {
    const scope = createSessionWorkspaceScope();
    const runtime: SwarmxRuntime = { runTool: async () => undefined, projectPath: "/repo", workspaceScope: scope };
    await scope.run("ses-moved", async () => {
      await syncWorkspace(runtime, "ses-moved");
      expect(scope.projectPath()).toBeUndefined();
    });
    expect(runtime.projectPath).toBe("/repo");
  });

  test("scopes projectPath per session before a catalogued local tool runs", async () => {
    const scope = createSessionWorkspaceScope();
    const runtime: SwarmxRuntime = {
      runTool: async () => undefined,
      projectPath: "/repo",
      workspaceScope: scope,
      resolveWorkspace: async () => identity("/repo-wt"),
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
        return { output: { ok: scope.projectPath() } };
      },
    );
    expect(localCalled).toBe(true);
    expect(result.output).toEqual({ ok: "/repo-wt" });
    // Outside the call scope the shared field is untouched.
    expect(runtime.projectPath).toBe("/repo");
  });
});
