/**
 * Broker-mode callers cannot complete through `swarm_complete`: they finish
 * with a final summary and the coordinator records the result.
 */
import { describe, expect, test } from "bun:test";

import { findToolSpec } from "../src/catalog";
import { executeSpec, type LocalDispatcher } from "../src/tools/proxy";
import {
  LocalToolError,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolSpec,
} from "../src/types";

const SESSION = "ses-1";
const BROKER = "broker/agent";

function specOf(name: string): ToolSpec {
  const spec = findToolSpec(name);
  if (spec === undefined) throw new Error(`missing catalogue spec: ${name}`);
  return spec;
}

const failLocal: LocalDispatcher = async () => {
  throw new Error("the local dispatcher must not run for a guarded tool");
};

const allowPermission = async (): Promise<void> => undefined;

describe("swarm_complete broker caller guard", () => {
  test("a broker-mode agent is refused with the swarm_worker_result path", async () => {
    const runtime = {
      runTool: async () => ({ ok: true }),
      listAgents: async () => [
        {
          id: BROKER,
          name: "broker-agent",
          mode: "subagent",
          hidden: false,
          permissions: [{ action: "swarm_complete", resource: "swarm_complete", effect: "deny" }],
        },
      ],
    } as unknown as SwarmxRuntime;
    const context: ToolExecuteContextLike = {
      sessionID: SESSION,
      agent: BROKER,
      messageID: "msg-1",
      id: "call-1",
    };

    const error = await executeSpec(
      specOf("swarm_complete"),
      runtime,
      {
        agent_name: "broker-agent",
        bead_id: "cell-a",
        summary: "Finished the assigned work.",
      },
      context,
      allowPermission,
      failLocal,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(LocalToolError);
    const refusal = error as LocalToolError;
    expect(refusal.message).toContain("runs in broker mode");
    expect(refusal.nextActions?.map((action) => action.tool)).toEqual(["swarm_worker_result"]);
  });
});
