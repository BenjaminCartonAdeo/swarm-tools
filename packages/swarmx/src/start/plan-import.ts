/**
 * Imports a mission plan from Markdown: exactly one fenced block whose info
 * string is `swarmx-mission` and whose body is JSON `{ task?, cells }`.
 *
 * Only structure is checked here; semantic rules (duplicate keys, dependencies,
 * file conflicts) belong to `rules.ts` (Task 17). Invalid JSON reports the byte
 * offset of the first syntax error, which is what a coordinator needs to fix it.
 */
import type { CellKind, CellSpec } from "./types.js";

const PLAN_INFO = "swarmx-mission";
const CELL_KINDS: readonly string[] = ["work", "research", "audit", "publish"];

interface FencedBlock {
  info: string;
  body: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

class JsonSyntaxScan {
  private index = 0;

  constructor(private readonly text: string) {}

  scan(): { offset: number; detail: string } | undefined {
    this.skipWhitespace();
    const valueError = this.value();
    if (valueError !== undefined) return valueError;
    this.skipWhitespace();
    if (this.index < this.text.length) {
      return this.fail(`unexpected ${JSON.stringify(this.text[this.index] ?? "")} after the JSON value`);
    }
    return undefined;
  }

  private skipWhitespace(): void {
    while (this.index < this.text.length && /[ \t\n\r]/.test(this.text[this.index] ?? "")) this.index += 1;
  }

  private fail(detail: string): { offset: number; detail: string } {
    return { offset: this.index, detail };
  }

  private value(): { offset: number; detail: string } | undefined {
    this.skipWhitespace();
    const char = this.text[this.index];
    if (char === undefined) return this.fail("unexpected end of JSON");
    if (char === "{") return this.object();
    if (char === "[") return this.array();
    if (char === '"') return this.string();
    if (char === "-" || (char >= "0" && char <= "9")) return this.number();
    for (const literal of ["true", "false", "null"]) {
      if (this.text.startsWith(literal, this.index)) {
        this.index += literal.length;
        return undefined;
      }
    }
    return this.fail(`unexpected character ${JSON.stringify(char)}`);
  }

  private object(): { offset: number; detail: string } | undefined {
    this.index += 1; // {
    this.skipWhitespace();
    if (this.text[this.index] === "}") {
      this.index += 1;
      return undefined;
    }
    for (;;) {
      this.skipWhitespace();
      if (this.text[this.index] !== '"') return this.fail("expected a property name");
      const keyError = this.string();
      if (keyError !== undefined) return keyError;
      this.skipWhitespace();
      if (this.text[this.index] !== ":") return this.fail("expected ':' after a property name");
      this.index += 1;
      const valueError = this.value();
      if (valueError !== undefined) return valueError;
      this.skipWhitespace();
      const separator = this.text[this.index];
      if (separator === ",") {
        this.index += 1;
        continue;
      }
      if (separator === "}") {
        this.index += 1;
        return undefined;
      }
      return this.fail("expected ',' or '}' after a property value");
    }
  }

  private array(): { offset: number; detail: string } | undefined {
    this.index += 1; // [
    this.skipWhitespace();
    if (this.text[this.index] === "]") {
      this.index += 1;
      return undefined;
    }
    for (;;) {
      const valueError = this.value();
      if (valueError !== undefined) return valueError;
      this.skipWhitespace();
      const separator = this.text[this.index];
      if (separator === ",") {
        this.index += 1;
        continue;
      }
      if (separator === "]") {
        this.index += 1;
        return undefined;
      }
      return this.fail("expected ',' or ']' after an array element");
    }
  }

  private string(): { offset: number; detail: string } | undefined {
    this.index += 1; // opening quote
    while (this.index < this.text.length) {
      const char = this.text[this.index] ?? "";
      if (char === '"') {
        this.index += 1;
        return undefined;
      }
      if (char === "\\") {
        const escape = this.text[this.index + 1];
        if (escape === undefined) return this.fail("unterminated string escape");
        if (escape === "u") {
          const hex = this.text.slice(this.index + 2, this.index + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return this.fail("invalid \\u escape in string");
          this.index += 6;
          continue;
        }
        if (!'"\\/bfnrt'.includes(escape)) return this.fail(`invalid escape \\${escape} in string`);
        this.index += 2;
        continue;
      }
      if (char < " ") return this.fail("unescaped control character in string");
      this.index += 1;
    }
    return this.fail("unterminated string");
  }

  private number(): { offset: number; detail: string } | undefined {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(this.text.slice(this.index));
    if (match === null) return this.fail("invalid number");
    this.index += match[0].length;
    return undefined;
  }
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
  const syntaxError = new JsonSyntaxScan(body).scan();
  if (syntaxError !== undefined) {
    return {
      error: `invalid JSON in "${PLAN_INFO}" block at position ${syntaxError.offset}: ${syntaxError.detail}`,
    };
  }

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
