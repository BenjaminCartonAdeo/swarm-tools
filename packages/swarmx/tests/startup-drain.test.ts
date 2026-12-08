/**
 * Task 10 — the startup drain of open missions must never block or break init.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createSwarmxPlugin } from "../src/index.js";
import { setupWorkUnitRuntime } from "../src/workunit/ports.js";
import { createFakeContext } from "./helpers.js";
import { closeSeededDatabases, fakePorts, seedUnit } from "./workunit-fixtures.js";

afterEach(async () => {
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
});
