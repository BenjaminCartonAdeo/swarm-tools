/**
 * Structural guard for the Task 6 split: `catalog.ts` stays a thin registry and
 * every area module under `src/tools/` stays reviewable in one sitting.
 *
 * These limits are the contract from
 * `~/.opencode/plan/2026-12-08-swarmx-refonte-b.md` (Task 6): when a module
 * outgrows its budget, split it along its existing groups instead of raising
 * the limit.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const CATALOG = join(ROOT, "src/catalog.ts");
const TOOLS_DIR = join(ROOT, "src/tools");

const CATALOG_MAX_LINES = 400;
const TOOL_MODULE_MAX_LINES = 800;

function lineCount(path: string): number {
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
  return text.endsWith("\n") ? lines.length - 1 : lines.length;
}

function toolModules(): string[] {
  return readdirSync(TOOLS_DIR)
    .filter((entry) => entry.endsWith(".ts"))
    .sort();
}

describe("module layout", () => {
  test(`src/catalog.ts has at most ${CATALOG_MAX_LINES} lines`, () => {
    const lines = lineCount(CATALOG);
    expect(lines).toBeLessThanOrEqual(CATALOG_MAX_LINES);
  });

  test(`every src/tools/*.ts module has fewer than ${TOOL_MODULE_MAX_LINES} lines`, () => {
    const oversized = toolModules()
      .map((entry) => ({ entry, lines: lineCount(join(TOOLS_DIR, entry)) }))
      .filter(({ lines }) => lines >= TOOL_MODULE_MAX_LINES);
    expect(oversized).toEqual([]);
  });

  test("no src/tools module imports ../catalog (no cycle)", () => {
    const offenders = toolModules().filter((entry) => {
      const source = readFileSync(join(TOOLS_DIR, entry), "utf8");
      return /from\s+["']\.\.\/catalog(?:\.js)?["']/.test(source);
    });
    expect(offenders).toEqual([]);
  });
});
