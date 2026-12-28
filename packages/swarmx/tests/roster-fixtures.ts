/**
 * Shared roster test fixtures: agent builders and the in-memory WorkUnit rig
 * used by roster.test.ts and agent-permissions.test.ts.
 */
import { afterAll, beforeAll } from "bun:test";
import { createInMemorySwarmMailLibSQL, type DatabaseAdapter } from "swarm-mail";

import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import type { RosterAgent } from "../src/roster";
import type { SwarmxRuntime } from "../src/types";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/workunit/ports";

export function agent(overrides: Partial<RosterAgent> & Pick<RosterAgent, "id">): RosterAgent {
  return {
    name: overrides.id,
    description: undefined,
    mode: "subagent",
    hidden: false,
    ...overrides,
  } as RosterAgent;
}

export interface RosterTestRuntime {
  readonly projectPath: NonNullable<ReturnType<typeof asProjectPath>>;
  readonly projectID: string;
  readonly db: DatabaseAdapter;
  readonly workUnit: WorkUnitRuntime;
  start(): Promise<void>;
  stop(): Promise<void>;
  runtimeWith(agents: readonly RosterAgent[]): SwarmxRuntime;
}

export function createRosterTestRuntime(projectID: string, slug: string): RosterTestRuntime {
  const projectPath = asProjectPath(`/tmp/swarmx-${slug}`)!;
  let swarmMail: Awaited<ReturnType<typeof createInMemorySwarmMailLibSQL>> | undefined;
  let db!: DatabaseAdapter;
  let workUnit!: WorkUnitRuntime;
  return {
    projectPath,
    projectID,
    get db() {
      return db;
    },
    get workUnit() {
      return workUnit;
    },
    async start() {
      swarmMail = await createInMemorySwarmMailLibSQL(slug);
      db = await swarmMail.getDatabase();
      await hiveFor(db, projectPath).runMigrations(projectPath);
      workUnit = await setupWorkUnitRuntime(db);
    },
    async stop() {
      await swarmMail?.close();
    },
    runtimeWith(agents) {
      return {
        runTool: async () => {
          throw new Error("must not spawn");
        },
        listAgents: async () => ({ data: agents }),
        projectID,
        projectPath,
        workUnit,
      };
    },
  };
}

/** Registers the runtime hooks for the current test suite and returns the rig. */
export function useRosterTestRuntime(projectID: string, slug: string): RosterTestRuntime {
  const rig = createRosterTestRuntime(projectID, slug);
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  return rig;
}
