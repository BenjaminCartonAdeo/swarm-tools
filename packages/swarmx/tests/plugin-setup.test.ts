/**
 * Regression guard for `createSwarmxPlugin().setup` wiring: the extracted
 * setup helpers must register the exact same hooks and tool catalogue, in the
 * same order, as the original monolithic setup.
 */
import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";

import { listToolNames } from "../src/catalog";
import { COMPACTION_HOOK_NAME } from "../src/compaction";
import { createSwarmxPlugin } from "../src/index";
import { TOKEN_PRESSURE_HOOK_NAME } from "../src/token-watchdog";
import { createFakeContext, type FakeContext } from "./helpers";

function createRecordingContext(): { readonly ctx: FakeContext; readonly order: string[] } {
  const base = createFakeContext();
  const order: string[] = [];
  const ctx: FakeContext = {
    ...base,
    tool: {
      ...base.tool,
      transform: (callback) => {
        order.push("tool.transform");
        return base.tool.transform(callback);
      },
      hook: (name, callback) => {
        order.push(`tool.hook:${name}`);
        return base.tool.hook(name, callback);
      },
    },
    session: {
      ...base.session,
      hook: (name, callback) => {
        order.push(`session.hook:${name}`);
        return base.session.hook(name, callback);
      },
    },
    permission: {
      ...base.permission,
      hook: (name, callback) => {
        order.push(`permission.hook:${name}`);
        return base.permission.hook(name, callback);
      },
    },
  };
  return { ctx, order };
}

describe("swarmx plugin setup registration", () => {
  test("registers tool transform, execute/permission hooks and session hooks in setup order", async () => {
    const { ctx, order } = createRecordingContext();

    await createSwarmxPlugin({ runtime: { workUnit: undefined } }).setup(ctx as unknown as Plugin.Context);

    expect(order).toEqual([
      "permission.hook:evaluate",
      "tool.transform",
      "tool.hook:execute.before",
      "tool.hook:execute.after",
      `session.hook:${TOKEN_PRESSURE_HOOK_NAME}`,
      `session.hook:${COMPACTION_HOOK_NAME}`,
      "session.hook:experimental.idle",
    ]);

    const [transform] = ctx.captures.toolTransforms;
    expect(transform).toBeDefined();
    const editor = ctx.createEditor();
    transform?.(editor);
    expect(editor.list().map((tool) => tool.name).sort()).toEqual(listToolNames());

    expect(ctx.captures.permissionHooks.get("evaluate")).toHaveLength(1);
    expect(ctx.captures.toolHooks.get("execute.before")).toHaveLength(1);
    expect(ctx.captures.toolHooks.get("execute.after")).toHaveLength(1);
    expect(ctx.captures.sessionHooks.get(TOKEN_PRESSURE_HOOK_NAME)).toHaveLength(1);
    expect(ctx.captures.sessionHooks.get(COMPACTION_HOOK_NAME)).toHaveLength(1);
    expect(ctx.captures.sessionHooks.get("experimental.idle")).toHaveLength(1);
  });

  test("idle hook without a WorkUnit runtime is a no-op", async () => {
    const { ctx } = createRecordingContext();
    await createSwarmxPlugin({ runtime: { workUnit: undefined } }).setup(ctx as unknown as Plugin.Context);

    const [idleHook] = ctx.captures.sessionHooks.get("experimental.idle") ?? [];
    expect(idleHook).toBeDefined();
    await expect(idleHook?.({ sessionID: "ses-1", idle_outcome: "failed" })).resolves.toBeUndefined();
  });
});
