/**
 * Dispatch hooks environment gate: auth failures invalidate the cached preflight
 * snapshot, while unclassifiable payloads (circular JSON) are ignored safely.
 */
import { describe, expect, test } from "bun:test";

import { createDispatchHooks } from "../src/hooks/dispatch-hooks";
import type { PreflightPorts } from "../src/start/preflight";
import type { LegacyMissionStateStore } from "../src/state";
import type { SwarmxRuntime } from "../src/types";
import type { WorkUnitRuntime } from "../src/workunit/ports";

const baseStore = { projectID: "proj" } as unknown as LegacyMissionStateStore;
const fakeWorkUnit = {
  store: { load: async () => ({ missionID: "m-1" }) },
} as unknown as WorkUnitRuntime;
const guards = { acquire: async () => true, release: async () => true };

function envPorts(onProbe: () => void): PreflightPorts {
  return {
    exists: (path) => path.endsWith("pom.xml") || path.endsWith("mvnw"),
    which: () => null,
    gitStatus: async () => null,
    environmentFingerprint: () => "fp-1",
    probeEnvironment: () => {
      onProbe();
      return { javaVersion: 'openjdk version "25"', mavenToolchain: true };
    },
  };
}

function rig() {
  let probes = 0;
  const runtime = {
    projectPath: "/fake-root",
    workUnit: fakeWorkUnit,
    sessionEvents: () => undefined,
  } as unknown as SwarmxRuntime;
  const hooks = createDispatchHooks(baseStore, runtime, guards, () => undefined, {
    preflightPorts: envPorts(() => {
      probes += 1;
    }),
    now: () => 0,
  });
  const event = (id: string) => ({
    tool: "subagent",
    sessionID: "ses-1",
    agent: "swarm/swarm-coordinator",
    id,
    input: { agent: "swarm/swarm-worker" },
    projectID: "proj",
  });
  const warm = async () => {
    await hooks.before(event("warm")).catch(() => undefined);
    expect(probes).toBe(1);
    await hooks.before(event("warm-2")).catch(() => undefined);
    expect(probes).toBe(1);
  };
  const after = async (id: string, extra: Record<string, unknown>) => {
    await hooks.after({ ...event(id), ...extra } as never);
  };
  const probesAfterNextBefore = async (): Promise<number> => {
    await hooks.before(event("next")).catch(() => undefined);
    return probes;
  };
  return { warm, after, probesAfterNextBefore };
}

describe("dispatch hooks auth failure invalidation", () => {
  test("401 error invalidates the cached environment snapshot", async () => {
    const r = rig();
    await r.warm();
    await r.after("call-1", { status: "error", error: new Error("HTTP 401 Unauthorized") });
    expect(await r.probesAfterNextBefore()).toBe(2);
  });

  test("403 error invalidates the cached environment snapshot", async () => {
    const r = rig();
    await r.warm();
    await r.after("call-1", { status: "error", error: { status: 403 } });
    expect(await r.probesAfterNextBefore()).toBe(2);
  });

  test("completed result with idle_outcome=failed and 403 invalidates the cache", async () => {
    const r = rig();
    await r.warm();
    await r.after("call-1", {
      status: "completed",
      result: { idle_outcome: "failed", detail: "forbidden by upstream" },
    });
    expect(await r.probesAfterNextBefore()).toBe(2);
  });

  test("a circular payload is swallowed and does not invalidate the cache", async () => {
    const r = rig();
    await r.warm();
    const circular: Record<string, unknown> = { status: 401 };
    circular.self = circular;
    await r.after("call-1", { status: "error", error: circular });
    expect(await r.probesAfterNextBefore()).toBe(1);
  });
});
