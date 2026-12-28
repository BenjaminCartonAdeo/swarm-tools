/**
 * Task 10 — the startup drain of open missions must never block or break init.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createSwarmxPlugin } from "../src/index.js";
import type { SessionEvent } from "../src/session-events.js";
import type { SwarmxRuntime } from "../src/types.js";
import { drainOpenMissionEffects } from "../src/workunit/startup-drain.js";
import { setupWorkUnitRuntime } from "../src/workunit/ports.js";
import { createFakeContext } from "./helpers.js";
import { closeSeededDatabases, fakePorts, seedUnit } from "./workunit-fixtures.js";

const previousStaleMs = process.env.SWARMX_STALE_MISSION_MS;

afterEach(async () => {
  if (previousStaleMs === undefined) delete process.env.SWARMX_STALE_MISSION_MS;
  else process.env.SWARMX_STALE_MISSION_MS = previousStaleMs;
  await closeSeededDatabases();
});

const P = "proj-startup-drain";
const COMPLETE_REQUEST = {
  project_key: "/work/spom",
  bead_id: "cell-1",
  agent_name: "worker",
  summary: "done",
};

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not reached before timeout");
}

async function effectState(db: Awaited<ReturnType<typeof seedUnit>>): Promise<string> {
  const result = await db.query("SELECT state FROM swarmx_effects WHERE effect_id = 'eff-c'");
  return String((result.rows[0] as { state: unknown }).state);
}

async function unitState(db: Awaited<ReturnType<typeof seedUnit>>): Promise<string> {
  const result = await db.query("SELECT state FROM swarmx_work_units WHERE id = 'unit-1'");
  return String((result.rows[0] as { state: unknown }).state);
}

describe("startup drain", () => {
  test("drains unknown effects of OPEN missions after startup without blocking init", async () => {
    const db = await seedUnit(
      [{ effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_REQUEST, state: "unknown" }],
      { project: P, sessionId: "ses_startup", missionState: "OPEN" },
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ports = fakePorts({
      cells: [{ status: "open" }, { status: "closed", completionOperationId: "eff-c" }],
      tool: async () => {
        await gate;
        return { ok: true };
      },
    });
    const ctx = createFakeContext({ projectId: P, storage: [] });

    await createSwarmxPlugin({
      workUnitDatabase: async () => db,
      workUnitEffectPorts: () => ports,
    }).setup(ctx as never);

    // Init resolved while the backend call is still held: the unit is not finalized yet.
    expect(await unitState(db)).toBe("PUBLISHING");
    await waitFor(() => ports.calls.length === 1);
    expect(await effectState(db)).toBe("in_flight");

    release();
    await waitFor(async () => (await effectState(db)) === "succeeded");
    expect(await unitState(db)).toBe("DONE");
    expect(ports.calls).toHaveLength(1);
  });

  test("a failing drain is logged and never rejects init", async () => {
    const db = await seedUnit(
      [{ effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_REQUEST, state: "unknown" }],
      { project: P, sessionId: "ses_startup", missionState: "OPEN" },
    );
    const runtime = await setupWorkUnitRuntime(db, { projectID: P });
    const broken = {
      ...runtime,
      commands: {
        ...runtime.commands,
        reconcile: async () => {
          throw new Error("drain exploded");
        },
      },
    };
    const lines: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as unknown as typeof process.stderr.write;
    try {
      const ctx = createFakeContext({ projectId: P, storage: [] });
      await expect(createSwarmxPlugin({ runtime: { workUnit: broken } }).setup(ctx as never)).resolves.toBeUndefined();
    } finally {
      process.stderr.write = original;
    }
    await waitFor(() => lines.join("").includes("drain exploded"));
    expect(lines.join("")).toContain("startup-drain");
  });

  test("finished and abandoned missions are skipped", async () => {
    for (const state of ["FINISHED", "ABANDONED"] as const) {
      const db = await seedUnit(
        [{ effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_REQUEST, state: "unknown" }],
        { project: P, sessionId: "ses_startup", missionState: state },
      );
      const ports = fakePorts({ cells: [{ status: "open" }] });
      const ctx = createFakeContext({ projectId: P, storage: [] });
      await createSwarmxPlugin({
        workUnitDatabase: async () => db,
        workUnitEffectPorts: () => ports,
      }).setup(ctx as never);

      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(ports.calls).toHaveLength(0);
      expect(await effectState(db)).toBe("unknown");
    }
  });

  test("an old OPEN mission emits a stale warning and decision without mutating state", async () => {
    const db = await seedUnit([], { project: P, sessionId: "ses_stale", missionState: "OPEN", missionPk: "mission-stale" });
    const old = Date.now() - 120_000;
    await db.query("UPDATE swarmx_missions SET created_at = ?, updated_at = ? WHERE id = 'mission-stale'", [old, old]);
    process.env.SWARMX_STALE_MISSION_MS = "60000";

    const workUnit = await setupWorkUnitRuntime(db, { projectID: P });
    const events: SessionEvent[] = [];
    const lines: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as unknown as typeof process.stderr.write;
    try {
      await drainOpenMissionEffects({
        workUnit,
        projectID: P,
        runTool: async () => ({ ok: true }),
        sessionEvents: (event: SessionEvent) => events.push(event),
      } as unknown as SwarmxRuntime);
    } finally {
      process.stderr.write = original;
    }

    const stale = events.find((event) => event.decision_type === "mission_stale_open");
    expect(stale).toBeDefined();
    expect(stale?.session_id).toBe("ses_stale");
    expect(stale?.payload).toMatchObject({
      project: P,
      missionPk: "mission-stale",
      missionId: "mission",
      state: "OPEN",
      thresholdMs: 60000,
    });
    expect(Number(stale?.payload.ageMs)).toBeGreaterThanOrEqual(60_000);
    expect(lines.join("")).toContain("startup-drain.stale-mission");

    const row = await db.query<{ state: string }>("SELECT state FROM swarmx_missions WHERE id = 'mission-stale'");
    expect(row.rows[0]?.state).toBe("OPEN");
  });

  test("a failing orphan-lock release is logged and does not propagate", async () => {
    const db = await seedUnit([], { project: P, sessionId: "ses_locks", missionState: "FINISHED" });
    const workUnit = await setupWorkUnitRuntime(db, { projectID: P });
    const failingDb = {
      query: async (sql: string, args?: unknown[]) => {
        if (sql.includes("swarmx_locks")) throw new Error("orphan lock failure");
        return db.query(sql, args);
      },
    } as unknown as typeof workUnit.db;
    const logged: Array<{ label: string; error: unknown }> = [];
    await drainOpenMissionEffects(
      {
        workUnit: { ...workUnit, db: failingDb, createEffectPorts: () => undefined },
        projectID: P,
        sessionEvents: { emit: () => undefined },
        runTool: async () => ({ ok: true }),
      } as unknown as SwarmxRuntime,
      (label, error) => logged.push({ label, error }),
    );
    const lockFailure = logged.find((entry) => entry.label === "startup-drain.locks");
    expect(lockFailure).toBeDefined();
    expect(String(lockFailure?.error)).toContain("orphan lock failure");
  });

  test("a fresh OPEN mission emits no stale decision", async () => {
    const db = await seedUnit([], { project: P, sessionId: "ses_fresh", missionState: "OPEN", missionPk: "mission-fresh" });
    const now = Date.now();
    await db.query("UPDATE swarmx_missions SET created_at = ?, updated_at = ? WHERE id = 'mission-fresh'", [now, now]);
    process.env.SWARMX_STALE_MISSION_MS = "60000";

    const workUnit = await setupWorkUnitRuntime(db, { projectID: P });
    const events: SessionEvent[] = [];
    await drainOpenMissionEffects({
      workUnit,
      projectID: P,
      runTool: async () => ({ ok: true }),
      sessionEvents: (event: SessionEvent) => events.push(event),
    } as unknown as SwarmxRuntime);

    expect(events.filter((event) => event.decision_type === "mission_stale_open")).toHaveLength(0);
    const row = await db.query<{ state: string }>("SELECT state FROM swarmx_missions WHERE id = 'mission-fresh'");
    expect(row.rows[0]?.state).toBe("OPEN");
  });
});
