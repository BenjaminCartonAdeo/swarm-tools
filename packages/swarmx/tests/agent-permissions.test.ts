import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createInMemorySwarmMailLibSQL } from "swarm-mail";

import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import {
  agentMissingWorkerTools,
  BROKER_COMPLETION_CONTRACT,
  RenderPromptError,
  REQUIRED_WORKER_TOOLS,
  WORKER_PROTOCOL_FALLBACK,
} from "../src/roster";
import { AgentNotDispatchableError, createMissionFromDraft, type MissionDraft } from "../src/start/create";
import { confirmDraft } from "../src/start/mission-confirm";
import {
  workerPermissionViolations,
  type MissionToolDeps,
} from "../src/start/mission-create";
import { renderCellPrompt } from "../src/start/prompt";
import { handleStartMission, type StartMissionInput } from "../src/start/mission-tool";
import { runRoster, runSetAgent } from "../src/tools/roster";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/workunit/ports";
import { loadCellSpec } from "../src/workunit/specs";
import type { AgentPermissionRule, DispatchAgentInfo, SwarmxRuntime } from "../src/types";

const PROJECT_PATH = asProjectPath("/tmp/swarmx-agent-permissions")!;
const PROJECT = "project-agent-permissions";

type InMemorySwarmMail = Awaited<ReturnType<typeof createInMemorySwarmMailLibSQL>>;

let swarmMail: InMemorySwarmMail;
let db: Awaited<ReturnType<InMemorySwarmMail["getDatabase"]>>;
let workUnit: WorkUnitRuntime;

const SPOM_PERMISSIONS: readonly AgentPermissionRule[] = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "edit", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "shell", resource: "*", effect: "allow" },
];

const ALLOWED_PERMISSIONS: readonly AgentPermissionRule[] = [
  { action: "*", resource: "*", effect: "allow" },
];

const PORTS = {
  exists: () => true,
  which: () => "/usr/bin/tool",
  gitStatus: async () => ({ dirty: false, files: [] as string[] }),
};

beforeAll(async () => {
  swarmMail = await createInMemorySwarmMailLibSQL("agent-permissions");
  db = await swarmMail.getDatabase();
  await hiveFor(db, PROJECT_PATH).runMigrations(PROJECT_PATH);
  workUnit = await setupWorkUnitRuntime(db);
});

afterAll(async () => {
  await swarmMail.close();
});

function runtimeWith(agents: DispatchAgentInfo[]): SwarmxRuntime {
  return {
    runTool: async () => {
      throw new Error("mission draft must not spawn a process");
    },
    listAgents: async () => ({ data: agents }),
    projectID: PROJECT,
    projectPath: PROJECT_PATH,
    workUnit,
  };
}

function missionInput(agent: string): StartMissionInput {
  return {
    raw_args: "--max-spawns 10",
    task: "Ship the mission",
    cells: [
      {
        key: "api",
        title: "Build the API",
        description: "Serve the endpoint",
        files: ["src/api.ts"],
        depends_on: [],
        kind: "work",
        agent,
      },
    ],
  };
}

describe("agentMissingWorkerTools", () => {
  test("recognises an agent whose deny-all permissions block the swarm worker tools", () => {
    expect(
      agentMissingWorkerTools({ permissions: SPOM_PERMISSIONS }),
    ).toEqual([...REQUIRED_WORKER_TOOLS]);
  });

  test("last matching permission wins and wildcard allow grants every tool", () => {
    expect(
      agentMissingWorkerTools({
        permissions: [
          ...SPOM_PERMISSIONS,
          { action: "swarm_complete", resource: "*", effect: "allow" },
        ],
      }),
    ).toEqual(["swarmmail_init", "swarm_progress"]);
    expect(agentMissingWorkerTools({ permissions: ALLOWED_PERMISSIONS })).toEqual([]);
    expect(agentMissingWorkerTools({ permissions: [] })).toEqual([]);
    expect(agentMissingWorkerTools({})).toEqual([]);
  });
});

describe("swarm_start_mission broker-mode acceptance", () => {
  const deniedAgent: DispatchAgentInfo = {
    id: "sdp-java-developer",
    name: "sdp-java-developer",
    description: "Implements Java backend changes",
    mode: "subagent",
    hidden: false,
    permissions: SPOM_PERMISSIONS,
  };
  const allowedAgent: DispatchAgentInfo = {
    id: "sdp-java-developer",
    name: "sdp-java-developer",
    description: "Implements Java backend changes",
    mode: "subagent",
    hidden: false,
    permissions: ALLOWED_PERMISSIONS,
  };

  test("accepts a draft whose worker agent cannot call swarm tools (broker mode)", async () => {
    const result = await handleStartMission(
      runtimeWith([deniedAgent]),
      { sessionID: "session-denied", agent: "build", messageID: "msg", id: "call" },
      missionInput("sdp-java-developer"),
      { preflightPorts: PORTS },
    );

    expect(result.status).toBe("needs_confirmation");
    expect(result.violations).toEqual([]);
  });

  test("workerPermissionViolations emits no refusal for a tool-denied agent", () => {
    expect(
      workerPermissionViolations(
        { api: "sdp-java-developer" },
        [
          {
            id: "sdp-java-developer",
            name: "sdp-java-developer",
            mode: "subagent",
            hidden: false,
            permissions: SPOM_PERMISSIONS,
          },
        ],
      ),
    ).toEqual([]);
  });

  test("allows a draft whose worker agent has the required swarm tools", async () => {
    const result = await handleStartMission(
      runtimeWith([allowedAgent]),
      { sessionID: "session-allowed", agent: "build", messageID: "msg", id: "call" },
      missionInput("sdp-java-developer"),
      { preflightPorts: PORTS },
    );

    expect(result.status).toBe("needs_confirmation");
    expect(result.violations).toEqual([]);
  });

  test("confirmation renders the broker prompt for a tool-denied worker agent", async () => {
    const session = "session-confirm-denied";
    const drafted = await handleStartMission(
      runtimeWith([allowedAgent]),
      { sessionID: session, agent: "build", messageID: "msg", id: "call" },
      missionInput("sdp-java-developer"),
      { preflightPorts: PORTS },
    );
    expect(drafted.status).toBe("needs_confirmation");
    const deps: MissionToolDeps = {
      runtime: runtimeWith([deniedAgent]),
      db,
      project: PROJECT,
      sessionId: session,
      projectPath: PROJECT_PATH,
      referenceMode: false,
    };

    const confirmed = await confirmDraft(deps, { confirm: drafted.hash });

    expect(confirmed?.status).toBe("created");
    expect(confirmed?.violations).toEqual([]);
    const cellId = confirmed?.cells?.[0]?.cell_id ?? "";
    expect((await loadCellSpec(db, cellId))?.protocolMode).toBe("broker");
    const dispatch = confirmed?.next_actions.find((action) => action.tool === "subagent");
    const prompt = String(dispatch?.args?.["prompt"] ?? "");
    expect(prompt).toContain(BROKER_COMPLETION_CONTRACT);
    expect(prompt).not.toContain(WORKER_PROTOCOL_FALLBACK);
  });

  test("persists protocol_mode native for an agent with the required swarm tools", async () => {
    const session = "session-confirm-allowed";
    const drafted = await handleStartMission(
      runtimeWith([allowedAgent]),
      { sessionID: session, agent: "build", messageID: "msg", id: "call" },
      missionInput("sdp-java-developer"),
      { preflightPorts: PORTS },
    );
    expect(drafted.status).toBe("needs_confirmation");
    const confirmed = await confirmDraft(
      {
        runtime: runtimeWith([allowedAgent]),
        db,
        project: PROJECT,
        sessionId: session,
        projectPath: PROJECT_PATH,
        referenceMode: false,
      },
      { confirm: drafted.hash },
    );
    expect(confirmed?.status).toBe("created");
    const cellId = confirmed?.cells?.[0]?.cell_id ?? "";
    expect((await loadCellSpec(db, cellId))?.protocolMode).toBe("native");
  });

  test("workerPermissionViolations refuses a hidden agent", () => {
    const violations = workerPermissionViolations(
      { api: "hidden-agent" },
      [{ id: "hidden-agent", name: "hidden-agent", mode: "subagent", hidden: true }],
    );
    expect(violations.map((violation) => violation.code)).toEqual(["agent_not_dispatchable"]);
    expect(violations[0]?.cells).toEqual(["api"]);
  });

  test("mission creation fails for a refused (hidden) agent", async () => {
    const draft: MissionDraft = {
      task: "Ship the mission",
      mode: "dev",
      flags: { fast: false, auto: false, confirmOnly: false, grill: false, acceptRisk: false },
      cells: [
        {
          key: "api",
          title: "Build the API",
          description: "Serve the endpoint",
          files: ["src/api.ts"],
          depends_on: [],
          kind: "work",
        },
      ],
      maxSpawns: 10,
      perCellIterations: 2,
    };
    const hiddenAgent: DispatchAgentInfo = {
      id: "hidden-agent",
      name: "hidden-agent",
      mode: "subagent",
      hidden: true,
      permissions: ALLOWED_PERMISSIONS,
    };
    const creation = createMissionFromDraft(runtimeWith([hiddenAgent]), {
      project: PROJECT,
      sessionId: "session-refused",
      projectPath: PROJECT_PATH,
      draft,
      agents: { api: "hidden-agent" },
    });
    await expect(creation).rejects.toThrow(AgentNotDispatchableError);
  });

  test("mission creation fails for an unknown agent when a roster is available", async () => {
    const draft: MissionDraft = {
      task: "Ship the mission",
      mode: "dev",
      flags: { fast: false, auto: false, confirmOnly: false, grill: false, acceptRisk: false },
      cells: [
        {
          key: "api",
          title: "Build the API",
          description: "Serve the endpoint",
          files: ["src/api.ts"],
          depends_on: [],
          kind: "work",
        },
      ],
      maxSpawns: 10,
      perCellIterations: 2,
    };
    const creation = createMissionFromDraft(runtimeWith([allowedAgent]), {
      project: PROJECT,
      sessionId: "session-unknown-agent-refused",
      projectPath: PROJECT_PATH,
      draft,
      agents: { api: "unknown-agent" },
    });

    await expect(creation).rejects.toThrow(AgentNotDispatchableError);
  });

  test("renderCellPrompt refuses a refused protocol mode", () => {
    expect(() =>
      renderCellPrompt({
        spec: {
          key: "api",
          title: "Build the API",
          description: "Serve the endpoint",
          files: ["src/api.ts"],
          depends_on: [],
          kind: "work",
        },
        cellId: "cell-1",
        epicId: "epic-1",
        workerProtocol: WORKER_PROTOCOL_FALLBACK,
        protocolMode: "refused",
        perCellIterations: 2,
        attempt: 1,
      }),
    ).toThrow(RenderPromptError);
  });

  test("swarm_roster exposes the capability contract for each agent", async () => {
    const result = await runRoster(
      runtimeWith([allowedAgent, deniedAgent]),
      { sessionID: "session-roster", agent: "build", messageID: "m", id: "c" },
    );
    const output = result.output as {
      agents: {
        id: string;
        capabilities: {
          protocol_mode: string;
          closing_path: string;
          required_worker_tools: string[];
          missing_worker_tools: string[];
        };
      }[];
    };
    const byId = new Map(output.agents.map((entry) => [entry.id, entry.capabilities]));
    expect(byId.get("sdp-java-developer")).toEqual({
      protocol_mode: "broker",
      required_worker_tools: [...REQUIRED_WORKER_TOOLS],
      missing_worker_tools: [...REQUIRED_WORKER_TOOLS],
      closing_path: "broker_worker_result",
    });
  });

  test("swarm_set_agent re-freezes the spec when the assigned agent changes protocol mode", async () => {
    const session = "session-refreeze";
    const created = await handleStartMission(
      runtimeWith([allowedAgent]),
      { sessionID: session, agent: "build", messageID: "msg", id: "call" },
      { ...missionInput("sdp-java-developer"), raw_args: "--auto --max-spawns 10" },
      { preflightPorts: PORTS },
    );
    expect(created.status).toBe("created");
    const cellId = created.cells?.[0]?.cell_id ?? "";
    const before = await loadCellSpec(db, cellId);
    expect(before?.protocolMode).toBe("native");
    expect(before?.renderedPrompt).not.toContain(BROKER_COMPLETION_CONTRACT);

    const result = await runSetAgent(
      runtimeWith([deniedAgent]),
      { sessionID: session, agent: "build", messageID: "m", id: "c" },
      { bead_id: cellId, agent: "sdp-java-developer" },
    );
    const output = result.output as {
      canonical_agent?: string;
      capabilities?: { closing_path?: string };
    };
    expect(output.canonical_agent).toBe("sdp-java-developer");
    expect(output.capabilities?.closing_path).toBe("broker_worker_result");

    const after = await loadCellSpec(db, cellId);
    expect(after?.protocolMode).toBe("broker");
    expect(after?.agentCanonique).toBe("sdp-java-developer");
    expect(after?.capabilities?.protocol_mode).toBe("broker");
    expect(after?.renderedPrompt).toContain(BROKER_COMPLETION_CONTRACT);
    expect(after?.renderedPrompt).not.toContain(WORKER_PROTOCOL_FALLBACK);
  });

  test("swarm_set_agent canonicalizes the swarm-worker alias", async () => {
    const session = "session-alias";
    const aliasedAgent: DispatchAgentInfo = {
      id: "swarm/swarm-worker",
      name: "swarm-worker",
      mode: "subagent",
      hidden: false,
      permissions: ALLOWED_PERMISSIONS,
    };
    const created = await handleStartMission(
      runtimeWith([aliasedAgent]),
      { sessionID: session, agent: "build", messageID: "msg", id: "call" },
      { ...missionInput("swarm/swarm-worker"), raw_args: "--auto --max-spawns 10" },
      { preflightPorts: PORTS },
    );
    expect(created.status).toBe("created");
    const cellId = created.cells?.[0]?.cell_id ?? "";
    const result = await runSetAgent(
      runtimeWith([aliasedAgent]),
      { sessionID: session, agent: "build", messageID: "m", id: "c" },
      { bead_id: cellId, agent: "swarm-worker" },
    );
    expect((result.output as { agent?: string }).agent).toBe("swarm/swarm-worker");
  });

  test("swarm_set_agent assigns a broker agent that lacks the required swarm tools", async () => {
    const session = "session-set-agent-broker";
    const created = await handleStartMission(
      runtimeWith([deniedAgent]),
      { sessionID: session, agent: "build", messageID: "msg", id: "call" },
      { ...missionInput("sdp-java-developer"), raw_args: "--auto --max-spawns 10" },
      { preflightPorts: PORTS },
    );
    expect(created.status).toBe("created");
    const cellId = created.cells?.[0]?.cell_id ?? "";
    expect(cellId.length).toBeGreaterThan(0);

    const result = await runSetAgent(
      runtimeWith([deniedAgent]),
      { sessionID: session, agent: "build", messageID: "m", id: "c" },
      { bead_id: cellId, agent: "sdp-java-developer" },
    );
    const output = result.output as { persisted?: boolean; agent?: string };
    expect(output.persisted).toBe(true);
    expect(output.agent).toBe("sdp-java-developer");
  });
});
