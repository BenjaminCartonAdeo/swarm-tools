import { expect, test } from "bun:test";
import { DispatchGateError } from "../src/types";

const dir = new URL("../assets/skills/swarmx-runbooks/", import.meta.url);
const read = (name: string) => Bun.file(new URL(name, dir)).text();

function triggersFrom(skill: string): Array<{ trigger: string; reference: string }> {
  const [, section] = skill.split("## Déclencheurs");
  return [...(section ?? "").matchAll(/^\| `([^`]+)` \| `([a-z-]+)` \|$/gm)].map((match) => ({
    trigger: match[1]!,
    reference: match[2]!,
  }));
}

test("the description carries the refusal strings the model sees", async () => {
  const skill = await read("SKILL.md");
  const description = skill.match(/^description: (.+)$/m)?.[1] ?? "";
  for (const token of ["prompt_mismatch", "dependency_not_done", "needs_changes", "PUBLISHING", "RETURNING"]) {
    expect(description).toContain(token);
  }
});

test("every runbook row resolves and the loading contract is explicit", async () => {
  const skill = await read("SKILL.md");
  expect(skill).toContain("## Chargement");
  expect(skill).toContain("n'est pas un id de skill");
  const [references] = skill.split("## Déclencheurs");
  const rows = [...references!.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]!);
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) expect(await Bun.file(new URL(`references/${row}.md`, dir)).exists()).toBe(true);
});

test("every trigger names a known reference", async () => {
  const skill = await read("SKILL.md");
  const [references, triggers] = skill.split("## Déclencheurs");
  const known = new Set([...references!.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]!));
  const named = [...(triggers ?? "").matchAll(/\| `([a-z-]+)` \|\s*$/gm)].map((m) => m[1]!);
  expect(named.length).toBeGreaterThan(0);
  for (const name of named) expect(known.has(name)).toBe(true);
});

test("a real refusal throws a message that selects the matching runbook", async () => {
  const skill = await read("SKILL.md");
  const triggers = triggersFrom(skill);
  const cases: Array<[DispatchGateError, string]> = [
    [new DispatchGateError("prompt_mismatch", "cell-1"), "prompt-mismatch"],
    [new DispatchGateError("dependency_not_done", "cell-1"), "dependency-failed"],
  ];

  for (const [refusal, expected] of cases) {
    const matched = triggers.find(({ trigger }) => refusal.message.includes(trigger));
    expect(matched?.reference).toBe(expected);
    expect(await Bun.file(new URL(`references/${expected}.md`, dir)).exists()).toBe(true);
  }
});
