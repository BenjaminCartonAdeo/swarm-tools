import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { catalogToolNames } from "../src/catalog";
import { HOST_TOOLS } from "../src/workunit/next-actions";

const root = join(import.meta.dir, "..");

const known = new Set<string>([...catalogToolNames(), ...HOST_TOOLS]);

function toolNames(source: string): string[] {
  return [...source.matchAll(/\b(?:swarm|hive)_[a-z][a-z_]*/g)].map((match) => match[0]);
}

function skill(...parts: string[]): string {
  return readFileSync(join(root, "assets/skills", ...parts), "utf8");
}

test("swarm-worker asset grants edit, shell, and swarm_complete", () => {
  const text = readFileSync(join(root, "assets/agents/swarm/swarm-worker.md"), "utf8");
  expect(text).toContain("action: edit");
  expect(text).toContain("action: shell");
  expect(text).toContain("swarm_complete");
});

test("swarm-coordinator asset denies direct implementation tools", () => {
  const text = readFileSync(join(root, "assets/agents/swarm/swarm-coordinator.md"), "utf8");
  expect(text).toContain("action: edit");
  expect(text).toContain("effect: deny");
  expect(text).toContain("action: shell");
});

test("swarm assets pin their models so an upgrade keeps them", () => {
  // The model lives in the asset, not in a post-install patch: `swarmx upgrade`
  // rewrites these files, so an unpinned model silently reverts to the default.
  const expected = {
    "swarm-coordinator.md": "model: opencode/subq-savant-1.4-free",
    "swarm-worker.md": "model: opencode-go/deepseek-v4.1-flash",
    "swarm-planner.md": "model: opencode-go/deepseek-v4.1-flash",
    "swarm-researcher.md": "model: opencode-go/deepseek-v4.1-flash",
  };
  for (const [file, line] of Object.entries(expected)) {
    expect(readFileSync(join(root, "assets/agents/swarm", file), "utf8")).toContain(line);
  }
});

test("the worker protocol is compressed and keeps the closing contract", () => {
  const text = skill("swarm-worker-protocol", "SKILL.md");
  expect(text.split("\n").length).toBeLessThanOrEqual(60);
  expect(text).toContain("swarm_complete");
  expect(text).toContain("Ne termine jamais ton tour pendant qu'une commande s'exécute");
  expect(text).not.toContain("RETRY");
});

test("every tool named in the coordination skills exists", () => {
  const sources = [
    skill("swarm-worker-protocol", "SKILL.md"),
    skill("swarm-coordination", "SKILL.md"),
    skill("swarm-jira-import", "SKILL.md"),
  ];
  const missing = new Set<string>();
  for (const source of sources) {
    for (const name of toolNames(source)) {
      if (!known.has(name)) missing.add(name);
    }
  }
  expect([...missing]).toEqual([]);
});
