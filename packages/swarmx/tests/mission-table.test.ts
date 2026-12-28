import { describe, expect, test } from "bun:test";

import {
  escapeTableCell,
  renderCellTable,
  renderCellWaves,
  type MissionTableCell,
} from "../src/start/mission-cells";

const ROWS: readonly MissionTableCell[] = [
  {
    key: "c1-plugin",
    title: "Durcissement plugin",
    agent: "typescript-pro",
    kind: "work",
    depends_on: [],
    files: ["a.ts", "b.ts", "c.ts", "d.ts"],
  },
  {
    key: "c2-refactors",
    title: "Refactos swarmx",
    agent: null,
    kind: "work",
    depends_on: ["c1-plugin"],
    files: [],
  },
  {
    key: "c3-audit",
    title: "Audit",
    agent: "qa-expert",
    kind: "audit",
    depends_on: ["c1-plugin", "c2-refactors"],
    files: [],
  },
  {
    key: "c4-close",
    title: "Clôture",
    agent: "",
    kind: "publish",
    depends_on: ["c3-audit"],
    files: [],
  },
];

describe("escapeTableCell", () => {
  test("escapes pipes and collapses newlines", () => {
    expect(escapeTableCell("A | B\nC\r\nD")).toBe("A \\| B C D");
  });
});

describe("renderCellTable", () => {
  test("renders the header and one row per cell with agent states and dependencies", () => {
    const table = renderCellTable(ROWS);
    const lines = table.split("\n");
    expect(lines[0]).toBe("| # | Cellule | Sous-agent | Type | Dépend de | Fichiers |");
    expect(lines[1]).toBe("|---|---------|-----------|------|-----------|----------|");
    expect(table).toContain("| 1 | c1-plugin — Durcissement plugin | typescript-pro | work | – | a.ts, b.ts, c.ts +1 |");
    expect(table).toContain("| 2 | c2-refactors — Refactos swarmx | à décider | work | c1-plugin | – |");
    expect(table).toContain("| 3 | c3-audit — Audit | qa-expert | audit | c1-plugin, c2-refactors | – |");
    expect(table).toContain("| 4 | c4-close — Clôture | (requis) | publish | c3-audit | – |");
  });

  test("escapes pipes in titles and caps large missions", () => {
    const piped: MissionTableCell = {
      key: "cell",
      title: "A | B\nC",
      agent: "worker",
      kind: "work",
      depends_on: [],
      files: [],
    };
    expect(renderCellTable([piped])).toContain("| 1 | cell — A \\| B C | worker | work | – | – |");

    const many = Array.from({ length: 51 }, (_, index) => ({
      key: `cell-${index + 1}`,
      agent: "worker",
      kind: "work" as const,
    }));
    const capped = renderCellTable(many);
    expect(capped).toContain("| 50 | cell-50 | worker | work | – | – |");
    expect(capped).not.toContain("cell-51");
    expect(capped).toContain("| … | 1 cellule(s) supplémentaire(s) | | | | |");
  });
});

describe("renderCellWaves", () => {
  test("derives waves from depends_on and marks parallel cells", () => {
    expect(renderCellWaves(ROWS)).toBe("Vagues : V1 = c1-plugin → V2 = c2-refactors → V3 = c3-audit → V4 = c4-close");
    const parallel: readonly MissionTableCell[] = [
      { key: "a", agent: "worker", kind: "work", depends_on: [] },
      { key: "b", agent: "worker", kind: "work", depends_on: [] },
      { key: "c", agent: "worker", kind: "work", depends_on: ["a", "b"] },
    ];
    expect(renderCellWaves(parallel)).toBe("Vagues : V1 = a, b (parallèle) → V2 = c");
  });

  test("renders the frozen consolidation spec row with the other mission cells", () => {
    const rows: readonly MissionTableCell[] = [
      ...ROWS,
      { key: "consolidation", title: "Consolidate epic", agent: "swarm/swarm-worker", kind: "work", depends_on: [] },
    ];
    const table = renderCellTable(rows);
    expect(table).toContain("| 5 | consolidation — Consolidate epic | swarm/swarm-worker | work | – | – |");
    expect(renderCellWaves(rows)).toContain("consolidation");
  });

  test("handles cycles and unknown dependencies without hanging", () => {
    const cyclic: readonly MissionTableCell[] = [
      { key: "a", agent: "worker", kind: "work", depends_on: ["b", "ghost"] },
      { key: "b", agent: "worker", kind: "work", depends_on: ["a"] },
    ];
    expect(renderCellWaves(cyclic)).toMatch(/^Vagues : V\d+ = /);
    expect(renderCellWaves([])).toBe("Vagues : –");
  });
});
