/**
 * A Hive cell closed by the coordinator carries no completion operation id.
 *
 * `hive_close` is the documented way a coordinator closes a reviewed cell, and
 * it records no identity. Treating that as a mismatch left the unit in
 * PUBLISHING with a mandatory failure even though the cell was already closed
 * (run 10, C1), and no tool could clear it.
 */
import { describe, expect, test } from "bun:test";

import { reconcileClosedCell } from "../src/workunit/effects/outcome";

const OP = "op:unit:abc:call-1:backend_complete";

describe("reconcileClosedCell", () => {
  test("a matching operation id succeeds", () => {
    const outcome = reconcileClosedCell({ status: "closed", completionOperationId: OP }, OP);
    expect(outcome).toMatchObject({ state: "succeeded" });
  });

  test("a coordinator close with no identity succeeds and records this operation", () => {
    const outcome = reconcileClosedCell({ status: "closed", completionOperationId: null }, OP);
    expect(outcome.state).toBe("succeeded");
    if (outcome.state !== "succeeded") throw new Error("unreachable");
    expect(outcome.result).toMatchObject({ completionOperationId: OP });
  });

  test("a different completion operation is still refused", () => {
    const outcome = reconcileClosedCell({ status: "closed", completionOperationId: "op:other" }, OP);
    expect(outcome).toMatchObject({ state: "failed_mandatory" });
  });
});
