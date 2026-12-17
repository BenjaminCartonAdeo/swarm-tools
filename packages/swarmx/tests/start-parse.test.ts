import { describe, expect, test } from "bun:test";

import { parseStartFlags } from "../src/start/flags";
import { importPlan } from "../src/start/plan-import";
import type { CellSpec } from "../src/start/types";

describe("parseStartFlags", () => {
  test("an empty argument string yields empty flags and an empty task", () => {
    const parsed = parseStartFlags("");
    expect(parsed.errors).toEqual([]);
    expect(parsed.task).toBe("");
    expect(parsed.flags).toEqual({
      fast: false,
      auto: false,
      confirmOnly: false,
      grill: false,
      acceptRisk: false,
    });
  });

  test("every boolean flag is recognised", () => {
    const table: readonly [string, keyof ReturnType<typeof parseStartFlags>["flags"]][] = [
      ["--fast", "fast"],
      ["--auto", "auto"],
      ["--confirm-only", "confirmOnly"],
      ["--grill", "grill"],
      ["--accept-risk", "acceptRisk"],
    ];
    for (const [flag, key] of table) {
      const parsed = parseStartFlags(`fix it ${flag}`);
      expect(parsed.errors).toEqual([]);
      expect(parsed.flags[key]).toBe(true);
      expect(parsed.task).toBe("fix it");
    }
  });

  test("--auto implies --fast", () => {
    const parsed = parseStartFlags("--auto");
    expect(parsed.errors).toEqual([]);
    expect(parsed.flags.auto).toBe(true);
    expect(parsed.flags.fast).toBe(true);
  });

  test("numeric flags accept both space and equals syntax", () => {
    const table: readonly [string, number | undefined, number | undefined][] = [
      ["--max-spawns 5", 5, undefined],
      ["--max-spawns=5", 5, undefined],
      ["--max-iterations 3", undefined, 3],
      ["--max-iterations=3", undefined, 3],
      ["--max-spawns 7 --max-iterations 2", 7, 2],
    ];
    for (const [args, maxSpawns, maxIterations] of table) {
      const parsed = parseStartFlags(`do work ${args}`);
      expect(parsed.errors).toEqual([]);
      expect(parsed.flags.maxSpawns).toBe(maxSpawns);
      expect(parsed.flags.maxIterations).toBe(maxIterations);
      expect(parsed.task).toBe("do work");
    }
  });

  test("non-positive or non-integer numbers are errors", () => {
    const table = ["--max-spawns 0", "--max-spawns -2", "--max-spawns 1.5", "--max-iterations abc", "--max-iterations"];
    for (const args of table) {
      const parsed = parseStartFlags(`task ${args}`);
      expect(parsed.errors.length).toBeGreaterThan(0);
      expect(parsed.errors[0]).toContain("max-");
    }
  });

  test("--jira takes a Jira key", () => {
    const ok = parseStartFlags("--jira SPOM-5988 task text");
    expect(ok.errors).toEqual([]);
    expect(ok.flags.jiraKey).toBe("SPOM-5988");
    expect(ok.task).toBe("task text");

    const withEquals = parseStartFlags("--jira=AHS-42");
    expect(withEquals.errors).toEqual([]);
    expect(withEquals.flags.jiraKey).toBe("AHS-42");
  });

  test("invalid Jira keys and a missing value are errors", () => {
    for (const args of ["--jira spom-5988", "--jira SPOM", "--jira 123-4", "--jira", "--jira SPOM-5988-1"]) {
      const parsed = parseStartFlags(args);
      expect(parsed.errors.length).toBeGreaterThan(0);
      expect(parsed.flags.jiraKey).toBeUndefined();
    }
  });

  test("--auto with --confirm-only is an error", () => {
    const parsed = parseStartFlags("--auto --confirm-only fix it");
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0]).toContain("--auto");
    expect(parsed.errors[0]).toContain("--confirm-only");
  });

  test("unknown flags are errors", () => {
    const parsed = parseStartFlags("fix --bogus it");
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0]).toContain("--bogus");
  });

  test("a boolean flag given a value is an error", () => {
    const parsed = parseStartFlags("--fast=true");
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0]).toContain("--fast");
  });

  test("quoted task text stays one token and keeps inner spaces", () => {
    const parsed = parseStartFlags(`--fast "fix the login bug" src/login.ts`);
    expect(parsed.errors).toEqual([]);
    expect(parsed.task).toBe("fix the login bug src/login.ts");

    const single = parseStartFlags(`'refactor: auth flow' --grill`);
    expect(single.errors).toEqual([]);
    expect(single.task).toBe("refactor: auth flow");
  });

  test("an unterminated quote is an error", () => {
    const parsed = parseStartFlags(`--fast "unterminated`);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0]).toContain("quote");
  });

  test("flags may appear before, between and after task tokens", () => {
    const parsed = parseStartFlags("first --fast second --max-iterations 2 third");
    expect(parsed.errors).toEqual([]);
    expect(parsed.task).toBe("first second third");
    expect(parsed.flags.fast).toBe(true);
    expect(parsed.flags.maxIterations).toBe(2);
  });
});

const CELL: CellSpec = {
  key: "api",
  title: "API",
  description: "Build it",
  files: ["src/api.ts"],
  depends_on: [],
  kind: "work",
};

function fenced(info: string, body: string): string {
  return ["```" + info, body, "```"].join("\n");
}

describe("importPlan", () => {
  test("reads one swarmx-mission block with a task and cells", () => {
    const markdown = [
      "# Plan",
      "Some prose.",
      fenced("swarmx-mission", JSON.stringify({ task: "ship it", cells: [CELL] })),
      "More prose.",
    ].join("\n");

    const result = importPlan(markdown);
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.task).toBe("ship it");
    expect(result.cells).toEqual([CELL]);
  });

  test("the task is optional", () => {
    const result = importPlan(fenced("swarmx-mission", JSON.stringify({ cells: [CELL] })));
    if ("error" in result) throw new Error(result.error);
    expect(result.task).toBeUndefined();
    expect(result.cells).toHaveLength(1);
  });

  test("CRLF markdown is tolerated", () => {
    const markdown = ["# Plan", fenced("swarmx-mission", JSON.stringify({ cells: [CELL] })), ""].join("\r\n");
    const result = importPlan(markdown);
    if ("error" in result) throw new Error(result.error);
    expect(result.cells).toEqual([CELL]);
  });

  test("other fenced blocks are ignored", () => {
    const markdown = [fenced("ts", "const a = 1;"), fenced("swarmx-mission", JSON.stringify({ cells: [CELL] }))].join("\n");
    const result = importPlan(markdown);
    if ("error" in result) throw new Error(result.error);
    expect(result.cells).toHaveLength(1);
  });

  test("zero swarmx-mission blocks is an error naming the info string", () => {
    const result = importPlan("# Plan\n\nNo block here.\n");
    expect("error" in result).toBe(true);
    if (!("error" in result)) return;
    expect(result.error).toContain("swarmx-mission");
  });

  test("several swarmx-mission blocks is an error naming the count", () => {
    const markdown = [
      fenced("swarmx-mission", JSON.stringify({ cells: [CELL] })),
      fenced("swarmx-mission", JSON.stringify({ cells: [CELL] })),
    ].join("\n");
    const result = importPlan(markdown);
    expect("error" in result).toBe(true);
    if (!("error" in result)) return;
    expect(result.error).toContain("2");
    expect(result.error).toContain("exactly one");
  });

  test("invalid JSON names the block and echoes the parser message", () => {
    const result = importPlan(fenced("swarmx-mission", '{"cells": [}'));
    expect("error" in result).toBe(true);
    if (!("error" in result)) return;
    expect(result.error).toContain('invalid JSON in "swarmx-mission" block');
    expect(result.error.length).toBeGreaterThan('invalid JSON in "swarmx-mission" block: '.length);
  });

  test("a body that is not an object with cells is refused with a reason", () => {
    for (const body of ["[]", "42", '{"cells": "nope"}', '{"cells": [{"key": 1}]}']) {
      const result = importPlan(fenced("swarmx-mission", body));
      expect("error" in result).toBe(true);
      if ("error" in result) expect(result.error.length).toBeGreaterThan(0);
    }
  });
});
