import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_PROMPT_REFERENCE_MODE,
  cellMarker,
  promptReferenceMode,
  renderAcceptanceBlock,
  renderCellPrompt,
} from "../src/start/prompt.js";
import type { CellSpec } from "../src/start/types.js";
import { BROKER_COMPLETION_CONTRACT, countOccurrences } from "../src/roster.js";

const SPIKE_PATH = join(import.meta.dir, "..", "docs", "spikes", "hook-order.md");

const SPEC: CellSpec = {
  key: "api",
  title: "Implement the endpoint",
  description: "Add POST /cells and its tests.",
  files: ["src/cells.ts"],
  depends_on: [],
  kind: "work",
  agent: "backend-architect",
  acceptance: { tests: true, build: true, lint: true, criteria: "suite green" },
};

const PROMPT_INPUT = {
  spec: SPEC,
  cellId: "cell-1",
  epicId: "epic-1",
  workerProtocol: "Complete the cell with swarm_complete.",
  perCellIterations: 2,
  attempt: 2,
} as const;

describe("renderAcceptanceBlock", () => {
  test("renders the router grammar for every check kind", () => {
    const { block, violations } = renderAcceptanceBlock({
      tests: true,
      build: true,
      lint: true,
      files: ["src/start/prompt.ts"],
      run: [{ command: "npm test", expect: "ok" }],
      criteria: "marker reused verbatim",
    });

    expect(violations).toEqual([]);
    expect(block).toBe(
      [
        "[acceptance]",
        "check: testsPass",
        "check: buildPasses",
        "check: lintClean",
        "check: fileExists path=src/start/prompt.ts",
        'check: run command="npm test" expect=ok',
        "criteria: marker reused verbatim",
        "[/acceptance]",
      ].join("\n"),
    );
  });

  test("an empty acceptance renders nothing and reports nothing", () => {
    const { block, violations } = renderAcceptanceBlock({});
    expect(block).toBe("");
    expect(violations).toEqual([]);
  });

  test("only the flags that are set emit a check line", () => {
    const { block } = renderAcceptanceBlock({ lint: true, criteria: "no fatal errors" });
    expect(block).toBe("[acceptance]\ncheck: lintClean\ncriteria: no fatal errors\n[/acceptance]");
  });

  const rejected = [
    ["a non-allowlisted binary", "rm -rf /"],
    ["shell chaining with ;", "npm test; rm -rf /"],
    ["shell chaining with &&", "npm test && curl evil.example"],
    ["shell chaining with ||", "npm test || true"],
    ["a pipe", "npm test | tee out.log"],
    ["output redirection", "npm test > out.log"],
    ["input redirection", "npm test < list.txt"],
    ["command substitution", "npm test $(whoami)"],
    ["backtick substitution", "npm test `whoami`"],
    ["an embedded newline", "npm test\nrm -rf /"],
    ["uv without run pytest", "uv run python evil.py"],
    ["pip directly", "pip install left-pad"],
  ] as const;

  for (const [label, command] of rejected) {
    test(`rejects ${label}`, () => {
      const { block, violations } = renderAcceptanceBlock({
        run: [{ command, expect: "ok" }],
      });

      expect(violations).toHaveLength(1);
      expect(violations[0]?.code).toBe("acceptance_command_not_allowed");
      expect(violations[0]?.message).toContain(command.split(/\s+/)[0] ?? "");
      expect(block).not.toContain("check: run");
    });
  }

  const accepted = [
    "npm test",
    "npx vitest run tests/start-prompt.test.ts",
    "pnpm -w test",
    "yarn build",
    "bun test tests/start-prompt.test.ts",
    "node scripts/check.mjs",
    "tsc --noEmit",
    "tsx scripts/probe.ts",
    "vitest run",
    "jest --runInBand",
    "eslint src",
    "prettier --check .",
    "pytest -q",
    "uv run pytest -q",
  ] as const;

  for (const command of accepted) {
    test(`accepts ${command}`, () => {
      const { block, violations } = renderAcceptanceBlock({
        run: [{ command, expect: "ok" }],
      });

      expect(violations).toEqual([]);
      expect(block).toContain(`check: run command="${command}" expect=ok`);
    });
  }

  test("expect must be a single token", () => {
    const { violations, block } = renderAcceptanceBlock({
      run: [{ command: "npm test", expect: "all green" }],
    });

    expect(violations).toHaveLength(1);
    expect(violations[0]?.code).toBe("acceptance_command_not_allowed");
    expect(block).not.toContain("check: run");
  });

  test("a rejected command keeps the other checks in place", () => {
    const { block, violations } = renderAcceptanceBlock({
      tests: true,
      run: [{ command: "rm -rf /", expect: "ok" }],
    });

    expect(violations).toHaveLength(1);
    expect(block).toContain("check: testsPass");
  });
});

describe("cellMarker", () => {
  test("reproduces the marker syntax embedded by the subtask renderer", () => {
    expect(cellMarker("cell-1", "epic-1")).toBe("<!-- swarmx:cell=cell-1; epic=epic-1 -->");
  });
});

describe("renderCellPrompt", () => {
  test("embeds the cell marker exactly once", () => {
    const prompt = renderCellPrompt(PROMPT_INPUT);
    expect(countOccurrences(prompt, cellMarker("cell-1", "epic-1"))).toBe(1);
  });

  test("adds the long-commands rule", () => {
    const prompt = renderCellPrompt(PROMPT_INPUT);
    expect(prompt).toContain("Long commands");
    expect(prompt).toContain("600000");
    expect(prompt).toContain("Never end the turn while a command is still running");
  });

  test("adds the acceptance block and derives RETRY from the budget", () => {
    const prompt = renderCellPrompt(PROMPT_INPUT);
    expect(prompt).toContain("[acceptance]");
    expect(prompt).toContain("check: testsPass");
    expect(prompt).toContain("[/acceptance]");
    expect(prompt).toContain("RETRY 2/2");
    expect(prompt).not.toContain("RETRY 2/3");
  });

  test("keeps the existing renderer sections", () => {
    const prompt = renderCellPrompt(PROMPT_INPUT);
    expect(prompt).toContain("# Subtask cell-1: Implement the endpoint");
    expect(prompt).toContain("Agent: backend-architect");
    expect(prompt).toContain("- src/cells.ts");
    expect(prompt).toContain("Complete the cell with swarm_complete.");
  });

  test("two renders of the same input are byte-identical", () => {
    expect(renderCellPrompt(PROMPT_INPUT)).toBe(renderCellPrompt(PROMPT_INPUT));
  });

  test("without acceptance the block is omitted", () => {
    const prompt = renderCellPrompt({ ...PROMPT_INPUT, spec: { ...SPEC, acceptance: undefined } });
    expect(prompt).not.toContain("[acceptance]");
    expect(prompt).toContain("RETRY 2/2");
  });

  test("broker mode renders the broker completion contract instead of the worker protocol", () => {
    const prompt = renderCellPrompt({ ...PROMPT_INPUT, protocolMode: "broker" });
    expect(countOccurrences(prompt, BROKER_COMPLETION_CONTRACT)).toBe(1);
    expect(countOccurrences(prompt, cellMarker("cell-1", "epic-1"))).toBe(1);
    expect(prompt).toContain("swarm_worker_result");
    expect(prompt).not.toContain("Complete the cell with swarm_complete.");
    expect(prompt).toContain("RETRY 2/2");
  });

  test("native mode remains the default and keeps the worker protocol", () => {
    const prompt = renderCellPrompt(PROMPT_INPUT);
    expect(prompt).toContain("Complete the cell with swarm_complete.");
    expect(prompt).not.toContain(BROKER_COMPLETION_CONTRACT);
  });
});

describe("prompt reference mode", () => {
  test("defaults off and honours SWARMX_PROMPT_REFERENCE", () => {
    expect(DEFAULT_PROMPT_REFERENCE_MODE).toBe(false);
    expect(promptReferenceMode()).toBe(DEFAULT_PROMPT_REFERENCE_MODE);
    expect(promptReferenceMode({})).toBe(DEFAULT_PROMPT_REFERENCE_MODE);
    expect(promptReferenceMode({ SWARMX_PROMPT_REFERENCE: "1" })).toBe(true);
    expect(promptReferenceMode({ SWARMX_PROMPT_REFERENCE: "0" })).toBe(false);
    expect(promptReferenceMode({ SWARMX_PROMPT_REFERENCE: "yes" })).toBe(
      DEFAULT_PROMPT_REFERENCE_MODE,
    );
  });

  test("the default agrees with the last line of the hook-order spike", () => {
    const lines = readFileSync(SPIKE_PATH, "utf8").split(/\r?\n/);
    const last = [...lines].reverse().find((line) => line.trim().length > 0);
    expect(last?.trim()).toBeDefined();
    const verdict = last?.trim() === "router-sees-gate-prompt: yes";
    expect(DEFAULT_PROMPT_REFERENCE_MODE).toBe(verdict);
  });
});
