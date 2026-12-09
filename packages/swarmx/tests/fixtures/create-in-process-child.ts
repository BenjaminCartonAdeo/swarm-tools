/**
 * Child process for `hive-visibility.integration.test.ts`.
 *
 * Runs under an isolated `HOME`/`XDG_*`/`SWARM_DB_PATH` (set by the real-CLI
 * fixture), creates a mission in the file database through the in-process
 * service, and prints the created ids as one JSON line. The parent then asks
 * the real `swarm` CLI whether it can see those cells.
 */
import { getSwarmMailDatabaseAdapter } from "swarm-mail";

import { hiveFor } from "../../src/hive-access";
import { asProjectPath } from "../../src/project-path";
import { createMissionFromDraft, type MissionDraft } from "../../src/start/create";
import { setupWorkUnitRuntime } from "../../src/workunit/ports";

const projectPath = asProjectPath(process.env.SWARMX_CHILD_PROJECT);
if (process.env.SWARM_DB_PATH === undefined || projectPath === undefined) {
  throw new Error("SWARM_DB_PATH and SWARMX_CHILD_PROJECT are required");
}

const db = await getSwarmMailDatabaseAdapter();
await hiveFor(db, projectPath).runMigrations(projectPath);
const workUnit = await setupWorkUnitRuntime(db);

const draft: MissionDraft = {
  task: "Child-process mission",
  mode: "dev",
  flags: {
    fast: false,
    auto: false,
    confirmOnly: false,
    grill: false,
    acceptRisk: false,
    maxSpawns: 4,
    maxIterations: 2,
  },
  cells: [
    {
      key: "api",
      title: "Child API",
      description: "Child API work",
      files: ["src/api.ts"],
      depends_on: [],
      kind: "work",
    },
    {
      key: "ui",
      title: "Child UI",
      description: "Child UI work",
      files: ["src/ui.tsx"],
      depends_on: ["api"],
      kind: "work",
    },
  ],
  maxSpawns: 4,
  perCellIterations: 2,
};

const created = await createMissionFromDraft(
  {
    runTool: async () => {
      throw new Error("the child never spawns a tool");
    },
    workUnit,
  },
  {
    project: "child-project",
    sessionId: "child-session",
    projectPath,
    draft,
    agents: {},
  },
);

await db.close?.();
console.log(JSON.stringify(created));
