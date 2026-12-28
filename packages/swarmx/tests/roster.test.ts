/**
 * Deterministic roster resolution (Task 5).
 *
 * Pins the dispatchability filter, whole-word/diacritic folding, technology
 * hints, tie handling and the absolute rule that `swarm-worker` is never a
 * silent default.
 */
import { describe, expect, test } from "bun:test";

import {
  agentCapabilities,
  agentProtocolMode,
  canonicalAgentID,
  listRoster,
  resolveAgent,
  unknownAgentCandidates,
  type RosterAgent,
} from "../src/roster";
import {
  rejectIfNotDispatchable,
  runResolveAgent,
  runSetAgent,
} from "../src/tools/roster";
import { agent, useRosterTestRuntime } from "./roster-fixtures";

const ROSTER: readonly RosterAgent[] = [
  agent({ id: "swarm-worker", description: "Dispatched subtask worker" }),
  agent({
    id: "typescript-pro",
    description: "TypeScript backend services with strict typing",
  }),
  agent({ id: "vue", description: "Vue single file components" }),
  agent({ id: "python-pro", description: "Python data pipelines" }),
  agent({ id: "prompt-engineer", description: "Prompt wording and documentation" }),
  agent({ id: "documentation-expert", description: "Reference documentation" }),
  agent({ id: "postgresql-pglite-pro", description: "SQL schemas and migrations" }),
  agent({ id: "test-automator", description: "Automated tests and coverage" }),
  agent({ id: "build", mode: "primary", description: "TypeScript feature implementation" }),
  agent({ id: "hidden-helper", hidden: true, description: "TypeScript feature implementation" }),
];

describe("canonicalAgentID", () => {
  test("maps a short worker name to its canonical roster id", () => {
    const roster = [agent({ id: "swarm/swarm-worker" }), agent({ id: "java-pro" })];
    expect(canonicalAgentID(roster, "swarm-worker")).toBe("swarm/swarm-worker");
    expect(canonicalAgentID(roster, "swarm/swarm-worker")).toBe("swarm/swarm-worker");
    expect(canonicalAgentID(roster, "java-pro")).toBe("java-pro");
  });

  test("returns undefined for an unknown agent", () => {
    expect(canonicalAgentID([agent({ id: "java-pro" })], "nope")).toBeUndefined();
    expect(canonicalAgentID([], "swarm-worker")).toBeUndefined();
  });

  test("resolves aliases by name and final path segment", () => {
    const roster = [
      agent({ id: "development/typescript-pro", name: "typescript-pro" }),
      agent({ id: "swarm/swarm-worker", name: "swarm-worker" }),
    ];
    expect(canonicalAgentID(roster, "typescript-pro")).toBe("development/typescript-pro");
    expect(canonicalAgentID(roster, "swarm-worker")).toBe("swarm/swarm-worker");
  });
});

describe("capability contract", () => {
  test("native, broker and refused map to an executable closing path", () => {
    const native = agentCapabilities({ permissions: [{ action: "*", resource: "*", effect: "allow" }] });
    expect(native.protocol_mode).toBe("native");
    expect(native.closing_path).toBe("native_swarm_complete");

    const broker = agentCapabilities({
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    });
    expect(broker.protocol_mode).toBe("broker");
    expect(broker.closing_path).toBe("broker_worker_result");

    const refused = agentCapabilities({ mode: "primary" });
    expect(refused.protocol_mode).toBe("refused");
    expect(refused.closing_path).toBe("none");
    expect(agentProtocolMode({ hidden: true })).toBe("refused");
  });
});

describe("swarm_set_agent canonicalization", () => {
  const PROJECT = "project-roster-canonical";
  const rig = useRosterTestRuntime(PROJECT, "roster-canonical");
  const runtimeWith = (agents: RosterAgent[]) => rig.runtimeWith(agents);

  test("runResolveAgent applies an explicit tier and exposes capabilities", async () => {
    const result = await runResolveAgent(
      runtimeWith([
        agent({ id: "swarm/swarm-worker", name: "swarm-worker" }),
        agent({ id: "fast" }),
      ]),
      { sessionID: "s-roster", agent: "build", messageID: "m", id: "c" },
      {
        cells: [
          { bead_id: "cell-1", title: "Zzz qqq", tier: "fast" },
          { title: "Plain task", files: ["src/a.ts"] },
        ],
      },
    );
    const output = result.output as {
      results: { bead_id?: string; agent: string | null; rationale: string; capabilities?: { closing_path: string } }[];
    };
    expect(output.results[0]).toMatchObject({ bead_id: "cell-1", agent: "fast", tier: "fast" });
    expect(output.results[0]?.capabilities?.closing_path).toBeDefined();
    expect(output.results[0]?.rationale).toContain("explicit tier fast");
    expect(output.results[1]?.agent).toBeNull();
    expect(result.content).toContain("2 cells");
  });

  test("unknown agent surfaces agent_unknown with roster candidates", async () => {
    const runtime = runtimeWith([
      agent({ id: "swarm/swarm-worker" }),
      agent({ id: "java-pro" }),
    ]);
    await expect(
      runSetAgent(
        runtime,
        { sessionID: "s-roster", agent: "build", messageID: "m", id: "c" },
        { bead_id: "cell-x", agent: "does-not-exist" },
      ),
    ).rejects.toMatchObject({
      code: "agent_unknown",
      message: expect.stringContaining("java-pro"),
    });
    expect(unknownAgentCandidates([agent({ id: "swarm/swarm-worker" }), agent({ id: "java-pro" })])).toEqual([
      "java-pro",
      "swarm/swarm-worker",
    ]);
  });
});

describe("rejectIfNotDispatchable", () => {
  test("rejects hidden and primary agents with a specific message", () => {
    const hidden = agent({ id: "shy", hidden: true });
    expect(() =>
      rejectIfNotDispatchable("swarm_set_agent", hidden, agentCapabilities(hidden)),
    ).toThrow(/is hidden/);

    const primary = agent({ id: "build", mode: "primary" });
    expect(() =>
      rejectIfNotDispatchable("swarm_set_agent", primary, agentCapabilities(primary)),
    ).toThrow(/is primary/);
  });

  test("rejects an agent whose closing path is none", () => {
    const entry = agent({ id: "no-closer" });
    expect(() =>
      rejectIfNotDispatchable("swarm_set_agent", entry, {
        protocol_mode: "refused",
        required_worker_tools: [],
        missing_worker_tools: [],
        closing_path: "none",
      }),
    ).toThrow(/has no executable closing path/);
  });

  test("accepts a dispatchable agent", () => {
    const entry = agent({ id: "ok" });
    expect(
      rejectIfNotDispatchable("swarm_set_agent", entry, agentCapabilities(entry)),
    ).toBeUndefined();
  });
});

describe("listRoster", () => {
  test("keeps only visible non-primary agents and sorts by id", () => {
    const listed = listRoster([
      agent({ id: "zeta" }),
      agent({ id: "build", mode: "primary" }),
      agent({ id: "alpha" }),
      agent({ id: "secret", hidden: true }),
    ]);

    expect(listed.map((entry) => entry.id)).toEqual(["alpha", "zeta"]);
  });

  test("does not mutate the input roster", () => {
    const input = [agent({ id: "zeta" }), agent({ id: "alpha" })];
    const listed = listRoster(input);
    expect(input.map((entry) => entry.id)).toEqual(["zeta", "alpha"]);
    expect(listed.map((entry) => entry.id)).toEqual(["alpha", "zeta"]);
  });
});

describe("resolveAgent", () => {
  test("is deterministic across identical calls", () => {
    const cell = { title: "TypeScript strict typing refactor", files: ["src/api.ts"] };
    const first = resolveAgent(cell, ROSTER);
    const second = resolveAgent(cell, ROSTER);
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  test("folds accents and case on whole words", () => {
    const roster = [
      agent({ id: "data", description: "Traitement des données et migration" }),
      agent({ id: "vue", description: "Vue single file components" }),
    ];

    const accented = resolveAgent({ title: "MIGRATION DES DONNEES", files: [] }, roster);
    expect(accented.agent).toBe("data");
    expect(accented.needs_arbitration).toBe(false);
  });

  test("whole-word matching: 'vue' never matches 'revue'", () => {
    const roster = [agent({ id: "vue", description: "Vue single file components" })];
    const result = resolveAgent({ title: "Revue des fichiers", files: [] }, roster);
    expect(result.agent).toBeNull();
    expect(result.needs_arbitration).toBe(true);
    expect(result.candidates).toEqual([]);
  });

  test("a tie returns needs_arbitration with sorted candidates", () => {
    const roster = [
      agent({ id: "zeta", description: "shared domain wording" }),
      agent({ id: "alpha", description: "shared domain wording" }),
    ];
    const result = resolveAgent({ title: "shared domain wording", files: [] }, roster);
    expect(result.agent).toBeNull();
    expect(result.needs_arbitration).toBe(true);
    expect(result.candidates).toEqual(["alpha", "zeta"]);
    expect(result.rationale).toContain("ambiguous");
  });

  test("a zero score returns needs_arbitration without candidates", () => {
    const result = resolveAgent({ title: "Zzz qqq", files: [] }, ROSTER);
    expect(result.agent).toBeNull();
    expect(result.needs_arbitration).toBe(true);
    expect(result.candidates).toEqual([]);
    expect(result.rationale).toContain("no roster agent matched");
  });

  test("an empty roster never produces a winner", () => {
    const result = resolveAgent({ title: "anything", files: ["a.ts"] }, []);
    expect(result.agent).toBeNull();
    expect(result.needs_arbitration).toBe(true);
    expect(result.candidates).toEqual([]);
  });

  test("never defaults to swarm-worker when no signal matches", () => {
    const result = resolveAgent({ title: "Fix login bug", files: [] }, ROSTER);
    expect(result.agent).toBeNull();
    expect(result.agent).not.toBe("swarm-worker");
    expect(result.needs_arbitration).toBe(true);
  });

  test("swarm-worker can only win through a mechanical keyword", () => {
    const rename = resolveAgent({ title: "Rename the helper", files: [] }, ROSTER);
    expect(rename.agent).toBe("swarm-worker");
    expect(rename.needs_arbitration).toBe(false);

    const boilerplate = resolveAgent({ title: "Mécanique boilerplate", files: [] }, ROSTER);
    expect(boilerplate.agent).toBe("swarm-worker");
  });

  test("hidden and primary agents are never resolved", () => {
    const roster = [
      agent({ id: "build", mode: "primary", description: "TypeScript feature implementation" }),
      agent({ id: "hidden-types", hidden: true, description: "TypeScript feature implementation" }),
      agent({ id: "vue", description: "Vue single file components" }),
    ];
    const result = resolveAgent(
      { title: "TypeScript feature implementation", files: ["src/feature.ts"] },
      roster,
    );
    expect(result.agent).toBeNull();
    expect(result.needs_arbitration).toBe(true);
  });

  test("technology hints map real extensions to their agents", () => {
    expect(resolveAgent({ title: "Implement feature", files: ["src/a.ts"] }, ROSTER).agent).toBe(
      "typescript-pro",
    );
    expect(resolveAgent({ title: "Implement feature", files: ["src/a.tsx"] }, ROSTER).agent).toBe(
      "typescript-pro",
    );
    expect(resolveAgent({ title: "Implement feature", files: ["src/App.vue"] }, ROSTER).agent).toBe(
      "vue",
    );
    expect(resolveAgent({ title: "Implement feature", files: ["jobs/a.py"] }, ROSTER).agent).toBe(
      "python-pro",
    );
    expect(resolveAgent({ title: "Implement feature", files: ["db/a.sql"] }, ROSTER).agent).toBe(
      "postgresql-pglite-pro",
    );
    expect(resolveAgent({ title: "Implement feature", files: ["tests/a.ts"] }, ROSTER).agent).toBe(
      "test-automator",
    );
  });

  test("a .md file under docs/ resolves to documentation-expert", () => {
    const result = resolveAgent({ title: "Implement feature", files: ["docs/a.md"] }, ROSTER);
    expect(result.agent).toBe("documentation-expert");
    expect(result.needs_arbitration).toBe(false);
  });
});
