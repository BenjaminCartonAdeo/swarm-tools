/**
 * Deterministic roster resolution (Task 5).
 *
 * Pins the dispatchability filter, whole-word/diacritic folding, technology
 * hints, tie handling and the absolute rule that `swarm-worker` is never a
 * silent default.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createInMemorySwarmMailLibSQL } from "swarm-mail";

import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import {
  agentCapabilities,
  agentProtocolMode,
  canonicalAgentID,
  listRoster,
  resolveAgent,
  unknownAgentCandidates,
  type RosterAgent,
} from "../src/roster";
import { runSetAgent } from "../src/tools/roster";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/workunit/ports";
import type { SwarmxRuntime } from "../src/types";

function agent(overrides: Partial<RosterAgent> & Pick<RosterAgent, "id">): RosterAgent {
  return {
    name: overrides.id,
    description: undefined,
    mode: "subagent",
    hidden: false,
    ...overrides,
  } as RosterAgent;
}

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
  const PROJECT_PATH = asProjectPath("/tmp/swarmx-roster-canonical")!;
  const PROJECT = "project-roster-canonical";
  let swarmMail: Awaited<ReturnType<typeof createInMemorySwarmMailLibSQL>>;
  let workUnit: WorkUnitRuntime;
  let db: Awaited<ReturnType<typeof swarmMail.getDatabase>>;

  beforeAll(async () => {
    swarmMail = await createInMemorySwarmMailLibSQL("roster-canonical");
    db = await swarmMail.getDatabase();
    await hiveFor(db, PROJECT_PATH).runMigrations(PROJECT_PATH);
    workUnit = await setupWorkUnitRuntime(db);
  });

  afterAll(async () => {
    await swarmMail.close();
  });

  function runtimeWith(agents: RosterAgent[]): SwarmxRuntime {
    return {
      runTool: async () => {
        throw new Error("must not spawn");
      },
      listAgents: async () => ({ data: agents }),
      projectID: PROJECT,
      projectPath: PROJECT_PATH,
      workUnit,
    };
  }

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
