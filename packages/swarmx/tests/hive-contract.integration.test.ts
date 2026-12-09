/**
 * Contract test: the real `swarm` CLI and Hive agree on the project key.
 *
 * Hive indexes cells by the repository path used at creation, never by the
 * OpenCode project id. Both cases are characterised here against the real CLI
 * with an isolated HOME/XDG and database.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { CliError, runTool } from "../src/cli";
import { createRealCli, type RealCli } from "./fixtures/real-cli";

const OPENCODE_PROJECT_ID = "125bb202237968bbd1fa930e97596a523e0f45da";
const TIMEOUT_MS = 60_000;

function cellIdOf(payload: unknown): string {
  if (typeof payload === "object" && payload !== null && "id" in payload) {
    const id = (payload as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  throw new Error(`hive_create returned no cell id: ${JSON.stringify(payload)}`);
}

function cellIdsOf(payload: unknown): string[] {
  const list = Array.isArray(payload) ? payload : [payload];
  return list.flatMap((cell) => {
    if (typeof cell !== "object" || cell === null || !("id" in cell)) return [];
    const id = (cell as { id?: unknown }).id;
    return typeof id === "string" ? [id] : [];
  });
}

describe("real swarm CLI ↔ Hive contract", () => {
  let cli: RealCli;
  const options = () => ({ binary: cli.binary, cwd: cli.repo, env: cli.env });

  beforeAll(async () => {
    cli = await createRealCli();
  });

  afterAll(async () => {
    await cli.cleanup();
  });

  test("hive_cells returns a cell under the repo path used at creation", async () => {
    const created = await runTool("hive_create", { title: "c", type: "task" }, options());
    const id = cellIdOf(created);

    const cells = await runTool("hive_cells", { project_key: cli.repo, id }, options());

    expect(cellIdsOf(cells)).toContain(id);
  }, TIMEOUT_MS);

  test("hive_cells fails with the tool JSON error when the key is an OpenCode project id", async () => {
    const created = await runTool("hive_create", { title: "c", type: "task" }, options());
    const id = cellIdOf(created);

    let caught: unknown;
    await runTool("hive_cells", { project_key: OPENCODE_PROJECT_ID, id }, options()).catch((error: unknown) => {
      caught = error;
    });

    expect(caught).toBeInstanceOf(CliError);
    const error = caught as CliError;
    expect(error.exitCode).toBe(1);
    expect(error.toolError).toBeDefined();
    expect(error.toolError!.message.length).toBeGreaterThan(0);
    expect(error.message).toContain(error.toolError!.message);
  }, TIMEOUT_MS);
});
