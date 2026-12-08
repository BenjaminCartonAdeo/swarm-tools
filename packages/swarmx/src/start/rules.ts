/**
 * Native validation and budget rules for `swarm_start_mission` (Task 17).
 *
 * Every function here is total: hostile input (no cells, duplicate keys,
 * cycles, 200 cells, a zero spawn budget) produces violations, never a throw,
 * and `validateCellSpecs` reports every problem at once so the coordinator can
 * fix the whole draft in one round trip.
 */
import type { CellSpec, Violation } from "./types.js";

/** Cell keys are lowercase kebab-case, e.g. `api-auth` or `publish`. */
const KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const WORKER_AGENT = "swarm/swarm-worker";
const WORKER_SHARE_LIMIT = 0.2;

export interface BudgetPlan {
  maxSpawns: number;
  perCellIterations: number;
  needed: number;
  warnings: string[];
}

function violation(code: Violation["code"], cells: string[], message: string): Violation {
  return { code, cells, message };
}

/**
 * Mirrors the legacy `detectFileConflicts` rule from
 * `swarm_validate_decomposition` (`swarm-decompose.ts`): a path is an exclusive
 * lock, so any file shared by two cells is a conflict — even when one cell
 * depends on the other. Dependency ordering does not soften the rule.
 */
export function validateCellSpecs(cells: readonly CellSpec[]): Violation[] {
  if (cells.length === 0) {
    return [violation("no_cells", [], "the mission has no cells")];
  }

  const violations: Violation[] = [];

  for (const cell of cells) {
    if (!KEY_PATTERN.test(cell.key)) {
      violations.push(
        violation(
          "bad_key",
          [cell.key],
          `cell key "${cell.key}" is not lowercase kebab-case (expected ${KEY_PATTERN.source})`,
        ),
      );
    }
  }

  const keyCounts = new Map<string, number>();
  for (const cell of cells) {
    keyCounts.set(cell.key, (keyCounts.get(cell.key) ?? 0) + 1);
  }
  for (const [key, count] of keyCounts) {
    if (count > 1) {
      violations.push(
        violation("duplicate_key", [key], `cell key "${key}" is used by ${count} cells`),
      );
    }
  }

  for (const cell of cells) {
    if (cell.kind === "work" && cell.files.length === 0) {
      violations.push(
        violation(
          "empty_files",
          [cell.key],
          `work cell "${cell.key}" must list at least one file (research, audit and publish cells may use files: [])`,
        ),
      );
    }
    if (
      cell.complexity !== undefined &&
      !(Number.isInteger(cell.complexity) && cell.complexity >= 1 && cell.complexity <= 5)
    ) {
      violations.push(
        violation(
          "bad_complexity",
          [cell.key],
          `cell "${cell.key}" has complexity ${String(cell.complexity)}; expected an integer from 1 to 5`,
        ),
      );
    }
  }

  const indexByKey = new Map<string, number>();
  cells.forEach((cell, index) => indexByKey.set(cell.key, index));

  cells.forEach((cell, index) => {
    for (const dependency of cell.depends_on) {
      const dependencyIndex = indexByKey.get(dependency);
      if (dependencyIndex === undefined) {
        violations.push(
          violation(
            "unknown_dependency",
            [cell.key, dependency],
            `cell "${cell.key}" depends on unknown cell "${dependency}"`,
          ),
        );
      } else if (dependencyIndex >= index) {
        violations.push(
          violation(
            "forward_dependency",
            [cell.key, dependency],
            `cell "${cell.key}" depends on "${dependency}", which does not precede it (forward or cyclic dependency)`,
          ),
        );
      }
    }
  });

  const owners = new Map<string, string[]>();
  for (const cell of cells) {
    for (const file of new Set(cell.files)) {
      if (file.trim() === "") continue;
      const cellsForFile = owners.get(file);
      if (cellsForFile === undefined) owners.set(file, [cell.key]);
      else if (!cellsForFile.includes(cell.key)) cellsForFile.push(cell.key);
    }
  }
  for (const [file, owningCells] of owners) {
    if (owningCells.length > 1) {
      violations.push(
        violation(
          "file_conflict",
          [...owningCells],
          `file "${file}" is claimed by ${owningCells.length} cells (${owningCells.join(", ")}); files are exclusive locks`,
        ),
      );
    }
  }

  return violations;
}

export function planBudget(input: {
  cells: readonly CellSpec[];
  resolvedAgents: Readonly<Record<string, string | null>>;
  mode: "audit" | "dev";
  maxSpawns?: number;
  maxIterations?: number;
  acceptRisk: boolean;
}): { plan: BudgetPlan; violations: Violation[] } {
  const perCellIterations = input.maxIterations ?? 2;
  const maxSpawns = input.maxSpawns ?? (input.mode === "audit" ? 10 : 20);
  const needed = input.cells.length * perCellIterations;
  const warnings: string[] = [];
  const violations: Violation[] = [];

  if (needed > maxSpawns && !input.acceptRisk) {
    violations.push(
      violation(
        "budget_exceeded",
        input.cells.map((cell) => cell.key),
        `${input.cells.length} cells × ${perCellIterations} iterations needs ${needed} spawns, above the ${maxSpawns} spawn budget; raise --max-spawns or pass --accept-risk`,
      ),
    );
  }

  const workerCells = input.cells.filter(
    (cell) => input.resolvedAgents[cell.key] === WORKER_AGENT,
  ).length;
  const workerShare = input.cells.length === 0 ? 0 : workerCells / input.cells.length;
  if (workerShare > WORKER_SHARE_LIMIT) {
    warnings.push(
      `${workerCells} of ${input.cells.length} cells (${Math.round(workerShare * 100)}%) resolve to ${WORKER_AGENT}, above the 20% share; prefer a mix of agents`,
    );
  }

  return { plan: { maxSpawns, perCellIterations, needed, warnings }, violations };
}
