/**
 * Task 20 — in-process Hive writes must be visible to the real `swarm` CLI.
 *
 * Waste scenario avoided: swarmx creates cells without the CLI, then the
 * coordinator asks the CLI for them and gets nothing. A child process with an
 * isolated file database creates a mission; the real CLI then has to list the
 * epic's children and show them through the legacy `swarm_status`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { runTool } from "../src/cli";
import { createRealCli, type RealCli } from "./fixtures/real-cli";

const CHILD = join(import.meta.dir, "fixtures", "create-in-process-child.ts");
const BUN = Bun.which("bun");
const TIMEOUT_MS = 60_000;

function cellIdsOf(payload: unknown): string[] {
  const list = Array.isArray(payload) ? payload : [payload];
  return list.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null || !("id" in entry)) return [];
    const id = (entry as { id?: unknown }).id;
    return typeof id === "string" ? [id] : [];
  });
}

function lastJsonLine(stdout: string): unknown {
  const lines = stdout.trim().split("\n").filter((line) => line.trim().startsWith("{"));
  const last = lines.at(-1);
  if (last === undefined) throw new Error(`child printed no JSON: ${stdout}`);
  return JSON.parse(last);
}

describe("in-process cells are visible to the real CLI", () => {
  let cli: RealCli;
  let created: { epicId: string; cells: { key: string; cellId: string }[] };
  const options = () => ({ binary: cli.binary, cwd: cli.repo, env: cli.env });

  beforeAll(async () => {
    cli = await createRealCli();
    if (BUN === null) return;
    const child = Bun.spawnSync([BUN, CHILD], {
      cwd: cli.repo,
      env: { ...process.env, ...cli.env, SWARMX_CHILD_PROJECT: cli.repo },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (child.exitCode !== 0) {
      throw new Error(`child exited ${child.exitCode}: ${child.stderr.toString()}`);
    }
    created = lastJsonLine(child.stdout.toString()) as typeof created;
  }, TIMEOUT_MS);

  afterAll(async () => {
    await cli.cleanup();
  });

  test.skipIf(BUN === null)("hive_cells lists the epic's children", async () => {
    const children = await runTool(
      "hive_cells",
      { project_key: cli.repo, parent_id: created.epicId },
      options(),
    );
    const ids = cellIdsOf(children);
    for (const cell of created.cells) expect(ids).toContain(cell.cellId);

    const ready = await runTool("hive_cells", { project_key: cli.repo, ready: true }, options());
    const readyIds = cellIdsOf(ready);
    const api = created.cells.find((cell) => cell.key === "api")!;
    const ui = created.cells.find((cell) => cell.key === "ui")!;
    expect(readyIds).toContain(api.cellId);
    expect(readyIds).not.toContain(ui.cellId);
  }, TIMEOUT_MS);

  test.skipIf(BUN === null)("the legacy swarm_status shows the children", async () => {
    const status = await runTool(
      "swarm_status",
      { epic_id: created.epicId, project_key: cli.repo },
      options(),
    );
    const parsed = typeof status === "object" && status !== null ? (status as Record<string, unknown>) : {};
    expect(parsed["epic_id"]).toBe(created.epicId);
    const agents = Array.isArray(parsed["agents"]) ? parsed["agents"] : [];
    const beadIds = agents.flatMap((agent) => {
      if (typeof agent !== "object" || agent === null) return [];
      const beadId = (agent as Record<string, unknown>)["bead_id"];
      return typeof beadId === "string" ? [beadId] : [];
    });
    for (const cell of created.cells) expect(beadIds).toContain(cell.cellId);
  }, TIMEOUT_MS);
});
