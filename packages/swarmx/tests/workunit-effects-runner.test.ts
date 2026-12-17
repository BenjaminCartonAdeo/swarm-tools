/**
 * Unit coverage for the backend_complete effect runner.
 *
 * Exercises rejection normalisation (JSON string, object, message fallback,
 * generic fallback), non-rejection paths (invalid JSON payload, direct success,
 * post-completion read), and the direct closed-cell success path.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { runWorkUnitEffect } from "../src/workunit/effects.js";
import {
  closeSeededDatabases,
  fakePorts,
  HOST,
  seedUnit,
} from "./workunit-fixtures.js";

const COMPLETE_ARGS = { project_key: "proj", task_id: "cell-1" };

afterEach(async () => {
  await closeSeededDatabases();
});

async function completeEffect(tool: () => Promise<unknown>) {
  const db = await seedUnit([
    { effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_ARGS },
  ]);
  const ports = fakePorts({ cells: [{ status: "open" }], tool });
  const effect = await runWorkUnitEffect(db, { effectId: "eff-c", host: HOST, ports });
  return { effect, ports };
}

describe("backend_complete rejection normalisation", () => {
  test("a JSON-string rejection is failed_mandatory with the error message", async () => {
    const { effect, ports } = await completeEffect(async () =>
      JSON.stringify({ success: false, error: "Verification Gate FAILED" }),
    );

    expect(effect.state).toBe("failed_mandatory");
    expect(JSON.parse(effect.error_json!)).toEqual({ message: "Verification Gate FAILED" });
    expect(ports.calls).toHaveLength(1);
  });

  test("an object rejection is failed_mandatory", async () => {
    const { effect, ports } = await completeEffect(async () => ({
      success: false,
      error: "cell already closed elsewhere",
    }));

    expect(effect.state).toBe("failed_mandatory");
    expect(JSON.parse(effect.error_json!)).toEqual({ message: "cell already closed elsewhere" });
    expect(ports.calls).toHaveLength(1);
  });

  test("falls back to message when error is absent or empty", async () => {
    for (const payload of [
      { success: false, message: "fallback message" },
      { success: false, error: "", message: "fallback message" },
    ]) {
      const { effect } = await completeEffect(async () => payload);
      expect(effect.state).toBe("failed_mandatory");
      expect(JSON.parse(effect.error_json!)).toEqual({ message: "fallback message" });
    }
  });

  test("falls back to a generic message when neither error nor message is present", async () => {
    for (const payload of [{ success: false }, { success: false, error: "", message: "" }]) {
      const { effect } = await completeEffect(async () => payload);
      expect(effect.state).toBe("failed_mandatory");
      expect(JSON.parse(effect.error_json!)).toEqual({ message: "backend completion rejected" });
    }
  });
});

describe("backend_complete non-rejection paths", () => {
  test("invalid JSON string is not treated as a rejection and still reconciles a closed cell", async () => {
    const db = await seedUnit([
      { effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_ARGS },
    ]);
    const ports = fakePorts({
      cells: [{ status: "open" }, { status: "closed" }],
      tool: async () => "not valid json {",
    });

    const effect = await runWorkUnitEffect(db, { effectId: "eff-c", host: HOST, ports });

    expect(effect.state).toBe("succeeded");
    expect(ports.calls).toHaveLength(1);
  });

  test("a non-rejection payload triggers the post-completion read and succeeds when closed", async () => {
    const db = await seedUnit([
      { effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_ARGS },
    ]);
    const ports = fakePorts({
      cells: [{ status: "open" }, { status: "closed" }],
      tool: async () => ({ success: true }),
    });

    const effect = await runWorkUnitEffect(db, { effectId: "eff-c", host: HOST, ports });

    expect(effect.state).toBe("succeeded");
    // One pre-call read, one post-completion read.
    expect(ports.order.filter((entry) => entry.startsWith("read:"))).toHaveLength(2);
    expect(ports.calls).toEqual([
      { name: "swarm_complete", args: { ...COMPLETE_ARGS, operation_id: "eff-c" } },
    ]);
  });

  test("a non-rejection payload stays unknown when the cell is still open", async () => {
    const db = await seedUnit([
      { effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_ARGS },
    ]);
    const ports = fakePorts({
      cells: [{ status: "open" }],
      tool: async () => ({ success: true }),
    });

    const effect = await runWorkUnitEffect(db, { effectId: "eff-c", host: HOST, ports });

    expect(effect.state).toBe("unknown");
    expect(JSON.parse(effect.error_json!)).toEqual({ message: "Hive cell not closed after completion" });
  });

  test("a cell already closed succeeds directly without calling the backend tool", async () => {
    const db = await seedUnit([
      { effectId: "eff-c", kind: "backend_complete", mandatory: true, request: COMPLETE_ARGS },
    ]);
    const ports = fakePorts({ cells: [{ status: "closed" }] });

    const effect = await runWorkUnitEffect(db, { effectId: "eff-c", host: HOST, ports });

    expect(effect.state).toBe("succeeded");
    expect(ports.calls).toHaveLength(0);
    expect(ports.order).toEqual(["read:proj:cell-1"]);
  });
});
