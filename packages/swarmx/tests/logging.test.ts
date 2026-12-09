/**
 * Task 30: every swallowed error is observable.
 *
 * - `logSwallowed` writes exactly one JSON line carrying scope, error name and
 *   message, plus caller data.
 * - A fitness scan refuses any silent catch in `src/` that lacks an explicit
 *   `// swarmx: intentional-swallow <reason>` annotation.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { logSwallowed } from "../src/log";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const MARKER = "swarmx: intentional-swallow";
const SILENT_CALLBACK = /\.catch\(\s*\(\s*\)\s*=>\s*(?:\{\s*\}|undefined)\s*\)/;
const UNUSED_BINDING = /catch\s*\(\s*_\w*\s*\)/;

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) files.push(path);
  }
  return files;
}

/** Strips `//` and `/* … *\/` comments so an empty body reads as empty. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

function catchBlockIsSilent(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? "";
  const catchIndex = line.indexOf("catch");
  if (catchIndex === -1) return false;
  const brace = line.indexOf("{", catchIndex + "catch".length);
  if (brace === -1) return false;

  const sameLine = line.slice(brace + 1);
  const sameLineClose = sameLine.indexOf("}");
  if (sameLineClose !== -1) return stripComments(sameLine.slice(0, sameLineClose)).trim() === "";

  let body = sameLine;
  for (let next = index + 1; next < lines.length; next += 1) {
    const candidate = lines[next] ?? "";
    const close = candidate.indexOf("}");
    if (close === -1) {
      body += `\n${candidate}`;
      continue;
    }
    body += `\n${candidate.slice(0, close)}`;
    break;
  }
  return stripComments(body).trim() === "";
}

interface SilentCatch {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

function findUnannotatedSilentCatches(): SilentCatch[] {
  const violations: SilentCatch[] = [];
  for (const file of sourceFiles(SRC)) {
    const lines = readFileSync(file, "utf8").split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;

      const annotatedHere = line.includes(MARKER);
      const silent = SILENT_CALLBACK.test(line) || UNUSED_BINDING.test(line) || catchBlockIsSilent(lines, index);
      if (!silent || annotatedHere) continue;

      // A marker inside the block also counts as an explicit annotation.
      const blockEnd = Math.min(lines.length, index + 6);
      const blockText = lines.slice(index, blockEnd).join("\n");
      if (blockText.includes(MARKER)) continue;
      violations.push({ file: file.slice(SRC.length + 1), line: index + 1, text: trimmed });
    }
  }
  return violations;
}

describe("logSwallowed", () => {
  test("writes one JSON line with scope, error name/message and data", () => {
    const chunks: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      logSwallowed("test:scope", new TypeError("boom"), { cell: "abc", attempt: 2 });
    } finally {
      process.stderr.write = original;
    }

    const lines = chunks.join("").trim().split("\n");
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(record.level).toBe("warn");
    expect(record.scope).toBe("test:scope");
    expect(record.name).toBe("TypeError");
    expect(record.message).toBe("boom");
    expect(record.cell).toBe("abc");
    expect(record.attempt).toBe(2);
    expect(typeof record.at).toBe("string");
  });

  test("no unannotated silent catch remains in src/", () => {
    const violations = findUnannotatedSilentCatches();
    const rendered = violations.map((entry) => `${entry.file}:${entry.line} ${entry.text}`);
    expect(rendered).toEqual([]);
  });
});
