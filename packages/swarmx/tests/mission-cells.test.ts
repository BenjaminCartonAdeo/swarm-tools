/**
 * Task 1 — `normalizeCells` and `parseCellSeed`, extracted from the start tool.
 *
 * Normalization owns shape only: a seed becomes a `CellSpec` or one
 * `invalid_input` violation naming the first defect. Semantic rules (empty
 * files, duplicate keys, budgets) belong to `validateCellSpecs` and are not
 * asserted here.
 */
import { describe, expect, test } from "bun:test";

import { normalizeCells } from "../src/start/mission-cells";
import type { CellSpec } from "../src/start/types";

function seed(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: "api",
    title: "Build the API",
    description: "Serve the endpoint",
    files: ["src/api.ts"],
    depends_on: [],
    kind: "work",
    ...overrides,
  };
}

function cellsOf(raw: readonly unknown[]): CellSpec[] {
  const result = normalizeCells(raw);
  if (!("cells" in result)) throw new Error(`expected cells, got ${JSON.stringify(result.violations)}`);
  return result.cells;
}

function violationsOf(raw: readonly unknown[]): { code: string; cells: string[]; message: string }[] {
  const result = normalizeCells(raw);
  if (!("violations" in result)) throw new Error("expected violations, got cells");
  return result.violations;
}

describe("normalizeCells", () => {
  test("accepts a valid work cell and trims its identity", () => {
    const cells = cellsOf([seed({ key: " api ", title: " Build the API " })]);

    expect(cells).toHaveLength(1);
    expect(cells[0]?.key).toBe("api");
    expect(cells[0]?.title).toBe("Build the API");
    expect(cells[0]?.description).toBe("Serve the endpoint");
    expect(cells[0]?.files).toEqual(["src/api.ts"]);
    expect(cells[0]?.depends_on).toEqual([]);
    expect(cells[0]?.kind).toBe("work");
  });

  test("keeps optional fields only when they are present", () => {
    const [full] = cellsOf([
      seed({ agent: "worker-api", tier: "heavy", complexity: 3, verification: "rerun" }),
    ]);
    expect(full?.agent).toBe("worker-api");
    expect(full?.tier).toBe("heavy");
    expect(full?.complexity).toBe(3);
    expect(full?.verification).toBe("rerun");

    const [bare] = cellsOf([seed()]);
    expect(bare !== undefined && "agent" in bare).toBe(false);
    expect(bare !== undefined && "tier" in bare).toBe(false);
    expect(bare !== undefined && "complexity" in bare).toBe(false);
    expect(bare !== undefined && "verification" in bare).toBe(false);
  });

  test("accepts files: [] here; empty_files is validateCellSpecs' violation", () => {
    const cells = cellsOf([seed({ files: [] })]);

    expect(cells[0]?.files).toEqual([]);
  });

  test("rejects a non-object seed", () => {
    const violations = violationsOf([42]);

    expect(violations).toHaveLength(1);
    expect(violations[0]?.code).toBe("invalid_input");
    expect(violations[0]?.message).toBe("cells[0] must be an object");
  });

  test("rejects a missing key", () => {
    const seedWithoutKey = seed();
    delete seedWithoutKey["key"];
    const violations = violationsOf([seedWithoutKey]);

    expect(violations).toHaveLength(1);
    expect(violations[0]?.code).toBe("invalid_input");
    expect(violations[0]?.message).toBe("cells[0].key must be a non-empty string");
    expect(violations[0]?.cells).toEqual([]);
  });

  test("rejects a bad kind", () => {
    const violations = violationsOf([seed({ kind: "party" })]);

    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toBe("cells[0].kind must be work, research, audit or publish");
    expect(violations[0]?.cells).toEqual(["api"]);
  });

  test("passes acceptance through untouched; rules own its shape", () => {
    const rawAcceptance = { tests: "yes" };
    const [cell] = cellsOf([seed({ acceptance: rawAcceptance })]);

    expect(JSON.parse(JSON.stringify(cell?.acceptance))).toEqual({ tests: "yes" });

    const [bare] = cellsOf([seed()]);
    expect(bare !== undefined && "acceptance" in bare).toBe(false);
  });

  test("rejects a non-string-array files or depends_on", () => {
    expect(violationsOf([seed({ files: "src/api.ts" })])[0]?.message).toBe(
      "cells[0].files must be an array of strings",
    );
    expect(violationsOf([seed({ depends_on: [1] })])[0]?.message).toBe(
      "cells[0].depends_on must be an array of strings",
    );
  });

  test("stops at the first bad cell and names its index", () => {
    const violations = violationsOf([seed({ key: "api" }), seed({ key: "ui", kind: "party" })]);

    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toBe("cells[1].kind must be work, research, audit or publish");
    expect(violations[0]?.cells).toEqual(["ui"]);
  });
});
