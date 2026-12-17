/**
 * Imports a mission plan from Markdown: exactly one fenced block whose info
 * string is `swarmx-mission` and whose body is JSON `{ task?, cells }`.
 *
 * Only structure is checked here; semantic rules (duplicate keys, dependencies,
 * file conflicts) belong to `rules.ts` (Task 17). Invalid JSON reports the
 * engine's syntax-error message (V8 includes the position when it has one).
 */
import type { CellKind, CellSpec } from "./types.js";
import { isRecord } from "../workunit/commands/json.js";

const PLAN_INFO = "swarmx-mission";
const CELL_KINDS: readonly string[] = ["work", "research", "audit", "publish"];

interface FencedBlock {
  info: string;
  body: string;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** Line scanner: opening fence with an info string, closing fence with none. */
function fencedBlocks(text: string): FencedBlock[] {
  const blocks: FencedBlock[] = [];
  let open: { info: string; bodyStart: number } | null = null;
  let offset = 0;

  for (const line of text.split("\n")) {
    const opening = /^ {0,3}```(.*)$/.exec(line);
    if (open === null) {
      if (opening !== null) {
        const info = (opening[1] ?? "").trim();
        if (!info.includes("`")) open = { info, bodyStart: offset + line.length + 1 };
      }
    } else if (/^ {0,3}```\s*$/.test(line)) {
      const bodyEnd = offset > open.bodyStart ? offset - 1 : open.bodyStart;
      blocks.push({ info: open.info, body: text.slice(open.bodyStart, bodyEnd) });
      open = null;
    }
    offset += line.length + 1;
  }

  return blocks;
}

function stringField(record: Record<string, unknown>, name: string, where: string): string | undefined {
  const value = record[name];
  if (typeof value !== "string") return `${where}.${name} must be a string`;
  return undefined;
}

function stringArrayField(record: Record<string, unknown>, name: string, where: string): string | undefined {
  const value = record[name];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    return `${where}.${name} must be an array of strings`;
  }
  return undefined;
}

function readCell(value: unknown, index: number): CellSpec | string {
  const where = `cells[${index}]`;
  if (!isRecord(value)) return `${where} must be an object`;
  for (const name of ["key", "title", "description"]) {
    const error = stringField(value, name, where);
    if (error !== undefined) return error;
  }
  for (const name of ["files", "depends_on"]) {
    const error = stringArrayField(value, name, where);
    if (error !== undefined) return error;
  }
  if (typeof value["kind"] !== "string" || !CELL_KINDS.includes(value["kind"])) {
    return `${where}.kind must be one of ${CELL_KINDS.join(", ")}`;
  }
  return value as unknown as CellSpec;
}

export function importPlan(markdown: string): { task?: string; cells: CellSpec[] } | { error: string } {
  const text = normalizeNewlines(markdown);
  const blocks = fencedBlocks(text).filter((block) => block.info === PLAN_INFO);

  if (blocks.length === 0) {
    return { error: `no fenced block with info string "${PLAN_INFO}" found in the plan` };
  }
  if (blocks.length > 1) {
    return { error: `found ${blocks.length} fenced "${PLAN_INFO}" blocks; expected exactly one` };
  }

  const body = blocks[0]!.body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    return {
      error: `invalid JSON in "${PLAN_INFO}" block: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!isRecord(parsed)) return { error: `"${PLAN_INFO}" block must contain a JSON object` };
  if (!Array.isArray(parsed["cells"])) return { error: `"${PLAN_INFO}" block needs a "cells" array` };

  const cells: CellSpec[] = [];
  for (let index = 0; index < parsed["cells"].length; index += 1) {
    const cell = readCell(parsed["cells"][index], index);
    if (typeof cell === "string") return { error: `invalid cell: ${cell}` };
    cells.push(cell);
  }

  const task = parsed["task"];
  if (task !== undefined && typeof task !== "string") {
    return { error: `"${PLAN_INFO}" block "task" must be a string when present` };
  }
  return task === undefined ? { cells } : { task, cells };
}
