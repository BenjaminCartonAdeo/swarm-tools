/**
 * Task 28: swarmx injects `push: false` while the caller's mission is OPEN.
 *
 * The backend finally receives the flag; the plugin side is covered by
 * `packages/opencode-swarm-plugin/src/hive-sync-push.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";

import { createSwarmxPlugin, setupWorkUnitRuntime } from "../src/index";
import { createMission } from "../src/workunit/mission";
import { createFakeContext } from "./helpers";

const PROJECT = "adeo";
const SESSION = "ses-push";

const databases: DatabaseAdapter[] = [];

afterEach(async () => {
  for (const db of databases.splice(0)) await db.close?.();
});

async function createRig(options: { readonly openMission: boolean }) {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  databases.push(db);
  const workUnit = await setupWorkUnitRuntime(db, {
    projectID: PROJECT,
    host: { hostInstanceId: "hive-sync-push", hostname: "test-host", pid: 1 },
  });
  if (options.openMission) {
    await createMission(db, {
      project: PROJECT,
      sessionId: SESSION,
      missionId: "work-push",
      allowNonCanonicalId: true,
      mode: "dev",
      budgetPolicy: { total: 2, perCellIterations: 2, workerShare: null, version: 1 },
    });
  }

  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const ctx = createFakeContext({ projectId: PROJECT });
  const plugin = createSwarmxPlugin({
    runtime: {
      runTool: async (name, args) => {
        calls.push({ name, args });
        return "ok";
      },
      workUnit,
    },
  });
  await plugin.setup(ctx as unknown as Plugin.Context);

  const transform = ctx.captures.toolTransforms[0];
  expect(transform).toBeDefined();
  const editor = ctx.createEditor();
  transform?.(editor);
  const tool = editor.get("hive_sync");
  expect(tool).toBeDefined();

  const execute = async (input: Record<string, unknown>): Promise<void> => {
    await tool?.execute(input, {
      sessionID: SESSION,
      agent: "build",
      messageID: "msg-push",
      id: "call-push",
    });
  };

  return { calls, execute };
}

describe("hive_sync push injection", () => {
  test("adds push:false while the mission is OPEN", async () => {
    const rig = await createRig({ openMission: true });

    await rig.execute({ auto_pull: false });

    expect(rig.calls).toEqual([{ name: "hive_sync", args: { auto_pull: false, push: false } }]);
  });

  test("leaves the input untouched without an OPEN mission", async () => {
    const rig = await createRig({ openMission: false });

    await rig.execute({ auto_pull: false });

    expect(rig.calls).toEqual([{ name: "hive_sync", args: { auto_pull: false } }]);
  });

  test("keeps an explicit push:true", async () => {
    const rig = await createRig({ openMission: true });

    await rig.execute({ auto_pull: false, push: true });

    expect(rig.calls).toEqual([{ name: "hive_sync", args: { auto_pull: false, push: true } }]);
  });
});
