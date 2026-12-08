import { describe, expect, test } from "bun:test";

import { planBudget, validateCellSpecs } from "../src/start/rules";
import type { CellSpec, Violation } from "../src/start/types";

function cell(overrides: Partial<CellSpec> & { key: string }): CellSpec {
  return {
    title: overrides.key,
    description: `work on ${overrides.key}`,
    files: [`src/${overrides.key}.ts`],
    depends_on: [],
    kind: "work",
    ...overrides,
  };
}

function codes(violations: readonly Violation[]): string[] {
  return violations.map((v) => v.code).sort();
}

const NO_AGENTS: Readonly<Record<string, string | null>> = {};

describe("validateCellSpecs", () => {
  test("no_cells: an empty mission is refused", () => {
    const violations = validateCellSpecs([]);
    expect(codes(violations)).toEqual(["no_cells"]);
    expect(violations[0]?.cells).toEqual([]);
  });

  test("duplicate_key: two cells cannot share a key", () => {
    const violations = validateCellSpecs([
      cell({ key: "api", files: ["src/api.ts"] }),
      cell({ key: "api", files: ["src/api-2.ts"] }),
    ]);
    expect(codes(violations)).toEqual(["duplicate_key"]);
    expect(violations[0]?.cells).toEqual(["api"]);
  });

  test("bad_key: keys are lowercase kebab-case", () => {
    const violations = validateCellSpecs([
      cell({ key: "Bad_Key", files: ["src/bad.ts"] }),
    ]);
    expect(codes(violations)).toEqual(["bad_key"]);
    expect(violations[0]?.cells).toEqual(["Bad_Key"]);
  });

  test("unknown_dependency: depends_on must point at a declared cell", () => {
    const violations = validateCellSpecs([
      cell({ key: "api", depends_on: ["ghost"] }),
    ]);
    expect(codes(violations)).toEqual(["unknown_dependency"]);
    expect(violations[0]?.cells).toEqual(["api", "ghost"]);
  });

  test("forward_dependency: depends_on must point at an earlier cell", () => {
    const violations = validateCellSpecs([
      cell({ key: "api", files: ["src/api.ts"], depends_on: ["web"] }),
      cell({ key: "web", files: ["src/web.ts"] }),
    ]);
    expect(codes(violations)).toEqual(["forward_dependency"]);
    expect(violations[0]?.cells).toEqual(["api", "web"]);
  });

  test("a cycle is reported as a forward dependency, not a hang", () => {
    const violations = validateCellSpecs([
      cell({ key: "a", files: ["src/a.ts"], depends_on: ["b"] }),
      cell({ key: "b", files: ["src/b.ts"], depends_on: ["a"] }),
    ]);
    expect(codes(violations)).toEqual(["forward_dependency"]);
    expect(violations[0]?.cells).toEqual(["a", "b"]);
  });

  test("file_conflict: a file belongs to a single cell", () => {
    const violations = validateCellSpecs([
      cell({ key: "api", files: ["src/shared.ts"] }),
      cell({ key: "web", files: ["src/shared.ts"] }),
    ]);
    expect(codes(violations)).toEqual(["file_conflict"]);
    expect([...(violations[0]?.cells ?? [])].sort()).toEqual(["api", "web"]);
  });

  test("file_conflict mirrors the legacy rule: dependency-ordered cells still conflict", () => {
    // Legacy `detectFileConflicts` (swarm-decompose.ts) treats every file as an
    // exclusive lock, whatever the dependency order.
    const violations = validateCellSpecs([
      cell({ key: "api", files: ["src/shared.ts"] }),
      cell({ key: "web", files: ["src/shared.ts"], depends_on: ["api"] }),
    ]);
    expect(codes(violations)).toEqual(["file_conflict"]);
  });

  test("empty_files: a work cell must name at least one file", () => {
    const violations = validateCellSpecs([cell({ key: "api", files: [] })]);
    expect(codes(violations)).toEqual(["empty_files"]);
    expect(violations[0]?.cells).toEqual(["api"]);
  });

  test("files: [] is accepted for research, audit and publish cells", () => {
    const violations = validateCellSpecs([
      cell({ key: "probe", kind: "research", files: [] }),
      cell({ key: "sweep", kind: "audit", files: [] }),
      cell({ key: "release", kind: "publish", files: [] }),
    ]);
    expect(violations).toEqual([]);
  });

  test("bad_complexity: complexity is an integer from 1 to 5", () => {
    const violations = validateCellSpecs([
      { ...cell({ key: "api" }), complexity: 6 } as unknown as CellSpec,
      { ...cell({ key: "web" }), complexity: 0 } as unknown as CellSpec,
    ]);
    expect(codes(violations)).toEqual(["bad_complexity", "bad_complexity"]);
    expect(violations.map((v) => v.cells)).toEqual([["api"], ["web"]]);
  });

  test("a valid mission has no violations", () => {
    const violations = validateCellSpecs([
      cell({ key: "api", files: ["src/api.ts"], complexity: 3 }),
      cell({ key: "web", files: ["src/web.ts"], depends_on: ["api"], kind: "research" }),
    ]);
    expect(violations).toEqual([]);
  });

  test("returns every violation at once (Review Focus 3)", () => {
    const violations = validateCellSpecs([
      cell({ key: "alpha", files: [] }), // empty_files
      cell({ key: "dup", files: ["src/dup.ts"] }),
      cell({ key: "dup", files: ["src/dup-2.ts"] }), // duplicate_key
      cell({ key: "early", files: ["src/early.ts"], depends_on: ["last"] }), // forward_dependency
      cell({ key: "last", files: ["src/last.ts"] }),
    ]);
    expect(codes(violations)).toEqual([
      "duplicate_key",
      "empty_files",
      "forward_dependency",
    ]);
  });

  test("hostile volume: 200 valid cells validate without throwing", () => {
    const cells = Array.from({ length: 200 }, (_, i) =>
      cell({ key: `cell-${i}`, files: [`src/cell-${i}.ts`] }),
    );
    expect(validateCellSpecs(cells)).toEqual([]);
  });
});

describe("planBudget", () => {
  test("perCellIterations defaults to 2; needed = cells × iterations", () => {
    const { plan, violations } = planBudget({
      cells: [cell({ key: "a" }), cell({ key: "b" })],
      resolvedAgents: NO_AGENTS,
      mode: "dev",
      acceptRisk: false,
    });
    expect(plan.perCellIterations).toBe(2);
    expect(plan.needed).toBe(4);
    expect(plan.maxSpawns).toBe(20);
    expect(violations).toEqual([]);
  });

  test("maxIterations overrides the per-cell iteration count", () => {
    const { plan } = planBudget({
      cells: [cell({ key: "a" }), cell({ key: "b" }), cell({ key: "c" })],
      resolvedAgents: NO_AGENTS,
      mode: "dev",
      maxIterations: 3,
      acceptRisk: true,
    });
    expect(plan.perCellIterations).toBe(3);
    expect(plan.needed).toBe(9);
  });

  test("maxSpawns defaults to 10 for audit and 20 for dev", () => {
    const audit = planBudget({ cells: [], resolvedAgents: NO_AGENTS, mode: "audit", acceptRisk: true });
    const dev = planBudget({ cells: [], resolvedAgents: NO_AGENTS, mode: "dev", acceptRisk: true });
    expect(audit.plan.maxSpawns).toBe(10);
    expect(dev.plan.maxSpawns).toBe(20);
  });

  test("8 cells × 2 fits in the dev budget of 20", () => {
    const cells = Array.from({ length: 8 }, (_, i) => cell({ key: `cell-${i}` }));
    const { plan, violations } = planBudget({
      cells,
      resolvedAgents: NO_AGENTS,
      mode: "dev",
      acceptRisk: false,
    });
    expect(plan.needed).toBe(16);
    expect(violations).toEqual([]);
  });

  test("12 cells × 2 exceeds 20 and is refused without acceptRisk", () => {
    const cells = Array.from({ length: 12 }, (_, i) => cell({ key: `cell-${i}` }));
    const refused = planBudget({
      cells,
      resolvedAgents: NO_AGENTS,
      mode: "dev",
      acceptRisk: false,
    });
    expect(refused.plan.needed).toBe(24);
    expect(codes(refused.violations)).toEqual(["budget_exceeded"]);
    expect(refused.violations[0]?.message).toContain("24");

    const accepted = planBudget({
      cells,
      resolvedAgents: NO_AGENTS,
      mode: "dev",
      acceptRisk: true,
    });
    expect(accepted.violations).toEqual([]);
  });

  test("the audit budget of 10 refuses 6 cells × 2 without acceptRisk", () => {
    const cells = Array.from({ length: 6 }, (_, i) => cell({ key: `cell-${i}` }));
    const { plan, violations } = planBudget({
      cells,
      resolvedAgents: NO_AGENTS,
      mode: "audit",
      acceptRisk: false,
    });
    expect(plan.maxSpawns).toBe(10);
    expect(codes(violations)).toEqual(["budget_exceeded"]);
  });

  test("200 cells with maxSpawns: 0 is handled without throwing", () => {
    const cells = Array.from({ length: 200 }, (_, i) =>
      cell({ key: `cell-${i}`, files: [`src/cell-${i}.ts`] }),
    );
    const { plan, violations } = planBudget({
      cells,
      resolvedAgents: NO_AGENTS,
      mode: "dev",
      maxSpawns: 0,
      acceptRisk: false,
    });
    expect(plan.maxSpawns).toBe(0);
    expect(plan.needed).toBe(400);
    expect(codes(violations)).toEqual(["budget_exceeded"]);
  });

  test("worker share of 3/10 warns (above 20 %)", () => {
    const cells = Array.from({ length: 10 }, (_, i) => cell({ key: `cell-${i}` }));
    const resolvedAgents: Record<string, string | null> = {
      "cell-0": "swarm/swarm-worker",
      "cell-1": "swarm/swarm-worker",
      "cell-2": "swarm/swarm-worker",
    };
    const { plan } = planBudget({
      cells,
      resolvedAgents,
      mode: "dev",
      acceptRisk: false,
    });
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain("20");
  });

  test("worker share of 2/10 does not warn", () => {
    const cells = Array.from({ length: 10 }, (_, i) => cell({ key: `cell-${i}` }));
    const resolvedAgents: Record<string, string | null> = {
      "cell-0": "swarm/swarm-worker",
      "cell-1": "swarm/swarm-worker",
    };
    const { plan } = planBudget({
      cells,
      resolvedAgents,
      mode: "dev",
      acceptRisk: false,
    });
    expect(plan.warnings).toEqual([]);
  });
});
