import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createInMemorySwarmMailLibSQL } from "swarm-mail";

import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import { agentMissingWorkerTools, REQUIRED_WORKER_TOOLS } from "../src/roster";
import { confirmDraft } from "../src/start/mission-confirm";
import type { MissionToolDeps } from "../src/start/mission-create";
import { handleStartMission, type StartMissionInput } from "../src/start/mission-tool";
import { runSetAgent } from "../src/tools/roster";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/workunit/ports";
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

describe("swarm_start_mission worker permission preflight", () => {
  test("refuses a draft whose worker agent cannot call swarm tools", async () => {
    const agent: DispatchAgentInfo = {
      id: "sdp-java-developer",
      name: "sdp-java-developer",
      description: "Implements Java backend changes",
      mode: "subagent",
      hidden: false,
      permissions: SPOM_PERMISSIONS,
    };
    const result = await handleStartMission(
      runtimeWith([agent]),
      { sessionID: "session-denied", agent: "build", messageID: "msg", id: "call" },
      missionInput("sdp-java-developer"),
      { preflightPorts: PORTS },
    );

    expect(result.status).toBe("invalid");
    expect(result.violations).toEqual([
      expect.objectContaining({
        code: "agent_swarm_tools_denied",
        cells: ["api"],
      }),
    ]);
    expect(result.violations[0]?.message).toContain("swarm_complete");
    expect(result.violations[0]?.message).toContain("swarmmail_init");
  });

  test("allows a draft whose worker agent has the required swarm tools", async () => {
    const agent: DispatchAgentInfo = {
      id: "sdp-java-developer",
      name: "sdp-java-developer",
      description: "Implements Java backend changes",
      mode: "subagent",
      hidden: false,
      permissions: ALLOWED_PERMISSIONS,
    };
    const result = await handleStartMission(
      runtimeWith([agent]),
      { sessionID: "session-allowed", agent: "build", messageID: "msg", id: "call" },
      missionInput("sdp-java-developer"),
      { preflightPorts: PORTS },
    );

    expect(result.status).toBe("needs_confirmation");
    expect(result.violations).toEqual([]);
  });

  test("refuses confirmation when the stored draft resolves to a denied worker agent", async () => {
    const allowed: DispatchAgentInfo = {
      id: "sdp-java-developer",
      name: "sdp-java-developer",
      description: "Implements Java backend changes",
      mode: "subagent",
      hidden: false,
      permissions: ALLOWED_PERMISSIONS,
    };
    const denied: DispatchAgentInfo = { ...allowed, permissions: SPOM_PERMISSIONS };
    const session = "session-confirm-denied";
    const drafted = await handleStartMission(
      runtimeWith([allowed]),
      { sessionID: session, agent: "build", messageID: "msg", id: "call" },
      missionInput("sdp-java-developer"),
      { preflightPorts: PORTS },
    );
    expect(drafted.status).toBe("needs_confirmation");
    const deps: MissionToolDeps = {
      runtime: runtimeWith([denied]),
      db,
      project: PROJECT,
      sessionId: session,
      projectPath: PROJECT_PATH,
      referenceMode: true,
    };

    const confirmed = await confirmDraft(deps, { confirm: drafted.hash });

    expect(confirmed?.status).toBe("invalid");
    expect(confirmed?.hash).toBe(drafted.hash);
    expect(confirmed?.violations).toEqual([
      expect.objectContaining({ code: "agent_swarm_tools_denied", cells: ["api"] }),
    ]);
  });

  test("swarm_set_agent refuses assigning a worker agent that lacks the required swarm tools", async () => {
    const denied: DispatchAgentInfo = {
      id: "sdp-java-developer",
      name: "sdp-java-developer",
      mode: "subagent",
      hidden: false,
      permissions: SPOM_PERMISSIONS,
    };
    await expect(
      runSetAgent(
        runtimeWith([denied]),
        { sessionID: "session-set-agent", agent: "swarm/swarm-coordinator", messageID: "m", id: "c" },
        { bead_id: "cell-1", agent: "sdp-java-developer" },
      ),
    ).rejects.toThrow(/cannot call required swarm worker tools/);
  });
});
