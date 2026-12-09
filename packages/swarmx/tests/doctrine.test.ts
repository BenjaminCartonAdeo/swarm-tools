/**
 * Doctrine contract tests (Task 24).
 *
 * The `/swarmx` command is a doctrine asset, not code: these tests keep it honest.
 * The state table is generated from the same tables the tools use, so prose cannot
 * drift from behaviour; every tool name is checked against the catalogue; the
 * runbooks are a fixed set with a fixed shape.
 */
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { catalogToolNames } from "../src/catalog";
import { HOST_TOOLS } from "../src/workunit/next-actions";
import { END_MARKER, START_MARKER, renderStateTable } from "../scripts/gen-doctrine";

const root = join(import.meta.dir, "..");
const commandPath = join(root, "assets/commands/swarmx.md");
const runbooksDir = join(root, "assets/skills/swarmx-runbooks/references");

const RUNBOOKS = [
  "abandon-cleanup",
  "dependency-failed",
  "dispatch-inputs-lost",
  "long-command-timeout",
  "needs-changes-loop",
  "prompt-mismatch",
  "start-modes",
  "stuck-publishing",
] as const;

const HEADINGS = ["## Symptom", "## Check", "## Action", "## Verify"] as const;

const command = readFileSync(commandPath);
const commandText = command.toString("utf8");

const known = new Set<string>([...catalogToolNames(), ...HOST_TOOLS]);

function toolNames(source: string): string[] {
  return [...source.matchAll(/\b(?:swarm|hive)_[a-z][a-z_]*/g)].map((match) => match[0]);
}

function generatedBlock(source: string): string {
  const start = source.indexOf(START_MARKER);
  const end = source.indexOf(END_MARKER);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return source.slice(start + START_MARKER.length, end).trim();
}

test("the /swarmx command stays at most 10 KiB", () => {
  expect(command.byteLength).toBeLessThanOrEqual(10_240);
});

test("the committed state table equals a fresh generation", () => {
  expect(generatedBlock(commandText)).toBe(renderStateTable());
});

test("every tool named in the command and runbooks exists", () => {
  expect(existsSync(runbooksDir)).toBe(true);
  const sources = [
    commandText,
    ...readdirSync(runbooksDir)
      .filter((name) => name.endsWith(".md"))
      .map((name) => readFileSync(join(runbooksDir, name), "utf8")),
  ];
  const missing = new Set<string>();
  for (const source of sources) {
    for (const name of toolNames(source)) {
      if (!known.has(name)) missing.add(name);
    }
  }
  expect([...missing]).toEqual([]);
});

test("exactly the eight runbook references exist, each short and four-headed", () => {
  expect(existsSync(runbooksDir)).toBe(true);
  const files = readdirSync(runbooksDir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.replace(/\.md$/, ""))
    .sort();
  expect(files).toEqual([...RUNBOOKS]);

  for (const name of files) {
    const body = readFileSync(join(runbooksDir, `${name}.md`), "utf8");
    expect(body.split("\n").length).toBeLessThanOrEqual(40);
    for (const heading of HEADINGS) {
      expect(body).toContain(heading);
    }
  }
});

test("the command restates no literal tool count", () => {
  expect(commandText).not.toMatch(/\b\d+ (tools|outils)\b/);
});
