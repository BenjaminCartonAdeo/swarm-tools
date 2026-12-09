/**
 * Task 8: in-process Hive reads.
 *
 * `readHiveCell` must go through `createHiveAdapter` over the shared database —
 * never through a spawned CLI tool — and resolve unknown cells to `null`.
 */
import { afterAll, describe, expect, test } from "bun:test";

import { createInMemorySwarmMailLibSQL } from "swarm-mail";

import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import { createWorkUnitEffectPorts } from "../src/workunit/ports";

const PROJECT_PATH = asProjectPath("/tmp/swarmx-hive-access")!;
const OTHER_PATH = asProjectPath("/tmp/swarmx-hive-access-other")!;

type InMemorySwarmMail = Awaited<ReturnType<typeof createInMemorySwarmMailLibSQL>>;

const databases: InMemorySwarmMail[] = [];
let seedCounter = 0;

async function seedDb() {
  const swarmMail = await createInMemorySwarmMailLibSQL(`hive-access-${seedCounter++}`);
  databases.push(swarmMail);
  const db = await swarmMail.getDatabase();
  await hiveFor(db, PROJECT_PATH).runMigrations(PROJECT_PATH);
  return db;
}

afterAll(async () => {
  for (const db of databases) await db.close();
});

describe("hiveFor", () => {
  test("is memoized per db and path", async () => {
    const db = await seedDb();
    const first = hiveFor(db, PROJECT_PATH);
    expect(hiveFor(db, PROJECT_PATH)).toBe(first);
    expect(hiveFor(db, OTHER_PATH)).not.toBe(first);

    const otherDb = await seedDb();
    expect(hiveFor(otherDb, PROJECT_PATH)).not.toBe(first);
  });
});

describe("readHiveCell", () => {
  test("returns the snapshot of an open cell, then of a closed one", async () => {
    const db = await seedDb();
    const hive = hiveFor(db, PROJECT_PATH);
    const cell = await hive.createCell(PROJECT_PATH, { title: "cell", type: "task" }, PROJECT_PATH);

    // A stub that throws proves the CLI path is gone.
    const ports = createWorkUnitEffectPorts(
      {
        runTool: async () => {
          throw new Error("runTool must not be called");
        },
      },
      db,
    );

    expect(await ports.readHiveCell(PROJECT_PATH, cell.id)).toEqual({ status: "open" });

    await hive.closeCell(
      PROJECT_PATH,
      cell.id,
      "done",
      { completion_operation_id: "op-1" },
      PROJECT_PATH,
    );

    expect(await ports.readHiveCell(PROJECT_PATH, cell.id)).toEqual({
      status: "closed",
      completionOperationId: "op-1",
      operationId: undefined,
    });
  });

  test("returns null for an unknown cell and for an id-shaped key", async () => {
    const db = await seedDb();
    const ports = createWorkUnitEffectPorts(
      { runTool: async () => { throw new Error("runTool must not be called"); } },
      db,
    );

    expect(await ports.readHiveCell(PROJECT_PATH, "bd-does-not-exist")).toBeNull();
    expect(await ports.readHiveCell(PROJECT_PATH, "cell-0123456789abcdef")).toBeNull();
  });
});
