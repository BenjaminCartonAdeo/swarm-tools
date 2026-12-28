/**
 * Task 22 — the dispatch gate verifies the prompt against the frozen cell spec.
 *
 * Byte-faithful prompts pass (CRLF and trailing whitespace are normalized);
 * truncated or placeholder prompts fail with the first divergence offset.
 * A bare cell marker is always expanded to the stored prompt (with or without
 * SWARMX_PROMPT_REFERENCE) when a spec row exists.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";

import { gateBefore, type DispatchBeforeEvent } from "../src/dispatch";
import { createMissionStateStore, type MissionStorageLike } from "../src/state";
import { DispatchGateError } from "../src/types";
import { createFakeContext } from "./helpers";
import { setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/workunit/ports";
import { assignCell, createMission } from "../src/workunit/mission";
import { saveCellSpec } from "../src/workunit/specs";
import { cellMarker } from "../src/start/prompt";
import type { LegacyMissionStateStore } from "../src/state";

const PROJECT = "proj";
const SESSION = "ses-1";
const COORDINATOR = "swarm/swarm-coordinator";
const WORKER = "swarm/swarm-worker";
const EPIC = "epic-9";
const BASE = "Implement the subtask.";

const AGENTS = [
  { id: COORDINATOR, name: "swarm-coordinator", mode: "primary" as const, hidden: false, permissions: [] },
  { id: "build", name: "build", mode: "primary" as const, hidden: false, permissions: [] },
  { id: WORKER, name: "swarm-worker", mode: "subagent" as const, hidden: false, permissions: [] },
];

const opened: DatabaseAdapter[] = [];
let callCounter = 0;

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close?.();
});

interface Rig {
  readonly db: DatabaseAdapter;
  readonly workUnit: WorkUnitRuntime;
  readonly store: LegacyMissionStateStore;
  readonly cellId: string;
  readonly renderedPrompt: string;
}

async function createRig(options: {
  cellId?: string;
  renderedPrompt?: string;
  specKey?: string;
  dependsOn?: string[];
  createSpec?: boolean;
} = {}): Promise<Rig> {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  opened.push(db);
  const workUnit = await setupWorkUnitRuntime(db, {
    host: { hostInstanceId: "host-1", hostname: "box", pid: 1 },
    isProcessAlive: () => true,
  });
  const mission = await createMission(db, {
    project: PROJECT,
    sessionId: SESSION,
    missionId: "m",
    allowNonCanonicalId: true,
    mode: "dev",
    budgetPolicy: { total: 10, perCellIterations: 3, workerShare: null, version: 1 },
  });
  const cellId = options.cellId ?? "cell-a";
  await assignCell(db, {
    project: PROJECT,
    cellId,
    missionPk: mission.id,
    agent: WORKER,
    ownerSessionId: SESSION,
  });
  const renderedPrompt = options.renderedPrompt ?? `${BASE}\n\n${cellMarker(cellId, EPIC)}`;
  if (options.createSpec !== false) {
    await saveCellSpec(db, {
      cellId,
      missionPk: mission.id,
      specKey: options.specKey ?? "a",
      spec: {
        key: options.specKey ?? "a",
        title: "A",
        description: "Do the thing.",
        files: ["src/a.ts"],
        depends_on: options.dependsOn ?? [],
        kind: "work",
      },
      renderedPrompt,
      waived: [],
      createdAt: 1,
    });
  }
  const ctx = createFakeContext({ agents: AGENTS, projectId: PROJECT });
  const store = createMissionStateStore(ctx.storage as unknown as MissionStorageLike, {
    projectID: PROJECT,
    listAgents: () => ctx.agent.list(),
  });
  return { db, workUnit, store, cellId, renderedPrompt };
}

function beforeEvent(prompt: string, id = `call-${callCounter++}`): DispatchBeforeEvent {
  return {
    tool: "subagent",
    sessionID: SESSION,
    agent: COORDINATOR,
    messageID: "msg-1",
    id,
    input: { agent: WORKER, prompt },
  };
}

async function dispatch(rig: Rig, prompt: string, id?: string): Promise<string> {
  const event = beforeEvent(prompt, id);
  await gateBefore(rig.store, event, rig.workUnit);
  return (event.input as { prompt: string }).prompt;
}

async function refusal(rig: Rig, prompt: string, id?: string): Promise<DispatchGateError> {
  const event = beforeEvent(prompt, id);
  const error = await gateBefore(rig.store, event, rig.workUnit).catch((candidate: unknown) => candidate);
  expect(error).toBeInstanceOf(DispatchGateError);
  return error as DispatchGateError;
}

function hasToken(prompt: string): boolean {
  return /\n\n<!-- swarmx:dispatch=[a-f0-9-]+ -->$/.test(prompt);
}

describe("prompt integrity gate", () => {
  test("the stored prompt verbatim passes and gets the dispatch token", async () => {
    const rig = await createRig();
    const prompt = await dispatch(rig, rig.renderedPrompt);
    expect(prompt.startsWith(rig.renderedPrompt)).toBe(true);
    expect(hasToken(prompt)).toBe(true);
  });

  test("the same prompt with CRLF line endings passes", async () => {
    const rig = await createRig();
    await dispatch(rig, rig.renderedPrompt.replace(/\n/g, "\r\n"));
  });

  test("trailing whitespace passes", async () => {
    const rig = await createRig();
    await dispatch(rig, `${rig.renderedPrompt}   \n\n`);
  });

  test("a coordinator addendum appended to the stored prompt passes", async () => {
    const rig = await createRig();
    await dispatch(rig, `${rig.renderedPrompt}\n## Coordinator addendum\n\nAlso check the edge case.`);
  });

  test("a truncated placeholder prompt fails with the first divergence offset", async () => {
    const marker = cellMarker("cell-a", EPIC);
    const prefix = `${BASE}\n\n${marker}\n\n`;
    const rendered = `${prefix}Full body with details.`;
    const rig = await createRig({ renderedPrompt: rendered });
    const got = `${prefix}[continues exactly as in the generated subtask prompt]`;

    const error = await refusal(rig, got);

    expect(error.reason).toBe("prompt_mismatch");
    expect(error.details).toMatchObject({
      divergence_offset: prefix.length,
      expected_length: rendered.length,
      got_length: got.length,
    });
    expect(error.details).toMatchObject({
      recovery: "bare_marker",
      runbook: "swarmx-runbooks/references/prompt-mismatch.md",
    });
    expect(error.message).toContain(`first divergence at byte ${prefix.length}`);
    expect(error.message).toContain("bare cell marker");
    expect(error.message).toContain("swarmx_cell_specs");
    expect(error.message).toContain("swarmx-runbooks/references/prompt-mismatch.md");
    const actions = error.details?.next_actions as Array<{ tool: string }> | undefined;
    expect(actions?.some((action) => action.tool === "subagent")).toBe(true);
    expect(actions?.some((action) => action.tool === "swarm_subtask_prompt")).toBe(true);
  });

  test("a prompt over 64 KB passes without a size cap", async () => {
    const rig = await createRig({
      renderedPrompt: `${BASE}\n\n${cellMarker("cell-a", EPIC)}\n\n${"line of text\n".repeat(6_000)}`,
    });
    expect(rig.renderedPrompt.length).toBeGreaterThan(64 * 1024);
    await dispatch(rig, rig.renderedPrompt);
  });

  test("an already attached matching dispatch token passes and another token is reused", async () => {
    const rig = await createRig();
    const first = await dispatch(rig, rig.renderedPrompt, "call-once");
    expect(hasToken(first)).toBe(true);

    // Replaying the same call with the token already attached is idempotent.
    const replay = await dispatch(rig, first, "call-once");
    expect(replay).toBe(first);

    const reused = await refusal(
      rig,
      `${rig.renderedPrompt}\n\n<!-- swarmx:dispatch=deadbeef -->`,
      "call-other",
    );
    expect(reused.reason).toBe("dispatch_token_reused");
  });

  test("a bare cell marker is accepted without SWARMX_PROMPT_REFERENCE and replaced by the frozen prompt", async () => {
    const rig = await createRig();
    const previous = process.env.SWARMX_PROMPT_REFERENCE;
    delete process.env.SWARMX_PROMPT_REFERENCE;
    try {
      const prompt = await dispatch(rig, cellMarker(rig.cellId, EPIC));
      expect(prompt.startsWith(rig.renderedPrompt)).toBe(true);
      expect(prompt.replace(/\n\n<!-- swarmx:dispatch=[a-f0-9-]+ -->$/, "")).toBe(rig.renderedPrompt);
      expect(hasToken(prompt)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.SWARMX_PROMPT_REFERENCE;
      else process.env.SWARMX_PROMPT_REFERENCE = previous;
    }
  });

  test("reference mode expands the cell marker to the stored prompt", async () => {
    const rig = await createRig();
    const previous = process.env.SWARMX_PROMPT_REFERENCE;
    process.env.SWARMX_PROMPT_REFERENCE = "1";
    try {
      const prompt = await dispatch(rig, cellMarker(rig.cellId, EPIC));
      expect(prompt.startsWith(rig.renderedPrompt)).toBe(true);
      expect(hasToken(prompt)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.SWARMX_PROMPT_REFERENCE;
      else process.env.SWARMX_PROMPT_REFERENCE = previous;
    }
  });

  test("reference mode refuses a marker of another cell without a spec (no unit)", async () => {
    const rig = await createRig({ cellId: "cell-other", createSpec: false });
    const previous = process.env.SWARMX_PROMPT_REFERENCE;
    process.env.SWARMX_PROMPT_REFERENCE = "1";
    try {
      const error = await refusal(rig, cellMarker("cell-other", EPIC));
      expect(error.reason).toBe("no_frozen_prompt");
      expect(error.details).toMatchObject({ reason_code: "no_frozen_prompt" });
      expect(error.message).toContain("swarmx_cell_specs");
      const units = await rig.db.query<{ count: number }>(
        "SELECT COUNT(id) AS count FROM swarmx_work_units",
      );
      expect(Number(units.rows[0]?.count ?? 0)).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.SWARMX_PROMPT_REFERENCE;
      else process.env.SWARMX_PROMPT_REFERENCE = previous;
    }
  });

  test("a cell without a spec row is refused with no_frozen_prompt and creates no unit", async () => {
    const rig = await createRig({ createSpec: false });
    const error = await refusal(rig, `Free-form prompt.\n\n${cellMarker(rig.cellId, EPIC)}`);
    expect(error.reason).toBe("no_frozen_prompt");
    expect(error.details).toMatchObject({ reason_code: "no_frozen_prompt" });
    const units = await rig.db.query<{ count: number }>(
      "SELECT COUNT(id) AS count FROM swarmx_work_units",
    );
    expect(Number(units.rows[0]?.count ?? 0)).toBe(0);
  });

  test("a cell from another mission is refused, not compared against its prompt", async () => {
    const rig = await createRig();
    // A cancelled mission's cells stay in the database; reusing one would compare
    // against that mission's frozen prompt and bind a cell the live mission never declared.
    const superseded = await createMission(rig.db, {
      project: PROJECT,
      sessionId: "ses-superseded",
      missionId: "m-superseded",
      allowNonCanonicalId: true,
      mode: "dev",
      budgetPolicy: { total: 10, perCellIterations: 3, workerShare: null, version: 1 },
    });
    const staleCell = "cell-stale";
    await saveCellSpec(rig.db, {
      cellId: staleCell,
      missionPk: superseded.id,
      specKey: "stale",
      spec: { key: "stale", title: "Stale", description: "Old cell.", files: [], depends_on: [], kind: "work" },
      renderedPrompt: `${BASE}\n\n${cellMarker(staleCell, EPIC)}`,
      waived: [],
      createdAt: 1,
    });

    const error = await refusal(rig, cellMarker(staleCell, EPIC));
    expect(error.reason).toBe("cell_mission_mismatch");
    expect(error.message).toContain("swarm_mission_status");
  });
});
