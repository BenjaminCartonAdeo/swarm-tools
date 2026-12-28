/**
 * Task 9 — the retry prompt carries the previous review feedback.
 *
 * In production a reviewer returned twelve blocking corrections; the retry
 * worker never saw them, because `swarm_spawn_retry` only produced a fresh
 * generic prompt. The section must be rendered when the retry spec is created —
 * the dispatch gate compares `swarmx_cell_specs.rendered_prompt` byte for byte,
 * so a post-hoc patch of an existing row would strand the worker again.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";

import { createSwarmxPlugin, setupWorkUnitRuntime, type WorkUnitRuntime } from "../src/index";
import { createMission, getMission, listUnits } from "../src/workunit/mission";
import { REVIEW_FEEDBACK_MAX_CHARS } from "../src/workunit/review-feedback";
import { renderReviewFeedbackSection } from "../src/workunit/review-feedback-section";
import { saveCellSpec, loadCellSpec } from "../src/workunit/specs";
import type { CellSpec } from "../src/start/types";
import { createFakeContext } from "./helpers";
import { MAX_TRANSIENT_RETRIES } from "../src/tools/proxy-rules";

const PROJECT = "proj";
const SESSION = "ses-1";
const EPIC = "epic-1";
const CELL = "cell-a";

const AGENTS = [
  { id: "swarm/swarm-coordinator", name: "swarm-coordinator", mode: "primary" as const, hidden: false, permissions: [] },
  { id: "swarm/swarm-worker", name: "swarm-worker", mode: "subagent" as const, hidden: false, permissions: [] },
];

/** The production shape: twelve blocking corrections returned by the reviewer. */
const TWELVE_ISSUES = Array.from({ length: 12 }, (_, index) => ({
  file: `src/file-${index}.ts`,
  line: index + 1,
  message: `correction number ${index}`,
}));

const BACKEND_BODY = "## ORIGINAL TASK\n\nDo the thing.";

const openedDatabases: DatabaseAdapter[] = [];

afterEach(async () => {
  for (const db of openedDatabases.splice(0)) await db.close?.();
});

interface ToolLike {
  execute(
    args: Record<string, unknown>,
    context: Record<string, unknown>,
  ): Promise<{ output?: unknown; content?: unknown }>;
}

interface Rig {
  readonly db: DatabaseAdapter;
  readonly runtime: WorkUnitRuntime;
  readonly missionPk: string;
  readonly retryTool: ToolLike;
}

async function createRig(backendBody = BACKEND_BODY): Promise<Rig> {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  openedDatabases.push(db);
  const runtime = await setupWorkUnitRuntime(db, {
    projectID: PROJECT,
    host: { hostInstanceId: "retry-feedback", hostname: "test-host", pid: 1 },
  });
  const mission = await createMission(db, {
    project: PROJECT,
    sessionId: SESSION,
    missionId: "m1",
    allowNonCanonicalId: true,
    epicId: EPIC,
    mode: "dev",
    budgetPolicy: { total: 10, perCellIterations: 3, workerShare: null, version: 1 },
  });

  const ctx = createFakeContext({ projectId: PROJECT, agents: AGENTS });
  const plugin = createSwarmxPlugin({
    runtime: {
      runTool: async () => JSON.stringify({ prompt: backendBody }),
      resolveWorkerCell: async () => undefined,
      resolveWorkerParentSession: async () => undefined,
      workUnit: runtime,
    },
  });
  await plugin.setup(ctx as never);
  // Let the startup drain settle before seeding units; it must see none.
  await new Promise((resolve) => setTimeout(resolve, 20));

  const transform = ctx.captures.toolTransforms[0];
  if (transform === undefined) throw new Error("the plugin registered no tool transform");
  const editor = ctx.createEditor();
  transform(editor);
  const retryTool = editor.list().find((entry) => entry.name === "swarm_spawn_retry");
  if (retryTool === undefined) throw new Error("swarm_spawn_retry is not registered");
  return { db, runtime, missionPk: mission.id, retryTool };
}

function context(): Record<string, unknown> {
  return { sessionID: SESSION, agent: "swarm/swarm-coordinator", messageID: "m", id: "call-1" };
}

async function seedUnit(
  rig: Rig,
  input: { id: string; state: string; verdict?: string | null; feedback?: string | null; attempt?: number },
): Promise<void> {
  await rig.db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, worker_agent,
        review_verdict, review_feedback_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 4, ?, ?, ?, 0, ?)`,
    [
      input.id,
      PROJECT,
      rig.missionPk,
      `call-${input.id}`,
      CELL,
      `idem-${input.id}`,
      input.attempt ?? 1,
      input.state,
      "swarm/swarm-worker",
      input.verdict ?? null,
      input.feedback ?? null,
      1_234,
    ],
  );
}

/** The spec of the failed attempt, frozen at mission creation. */
const ORIGINAL_SPEC: CellSpec = {
  key: "a",
  title: "Implement the handler",
  description: "Do the thing.",
  files: ["src/handler.ts"],
  depends_on: [],
  kind: "work",
  acceptance: { run: [{ command: "bun test tests/handler.test.ts", expect: "0 fail" }], criteria: "the handler works" },
};

async function seedOriginalSpec(rig: Rig): Promise<void> {
  await saveCellSpec(rig.db, {
    cellId: CELL,
    missionPk: rig.missionPk,
    specKey: "a",
    spec: ORIGINAL_SPEC,
    renderedPrompt: "FROZEN PROMPT FROM THE FIRST ATTEMPT",
    waived: [{ dependencyId: "cell-dep", reason: "shipped earlier", at: 7 }],
    createdAt: 11,
  });
}

function retryArgs(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    bead_id: CELL,
    epic_id: EPIC,
    original_prompt: "Implement the handler",
    attempt: 1,
    files: ["src/handler.ts"],
    failure_reason: "TypeError: handler is not a function",
    ...overrides,
  };
}

function promptOf(result: { output?: unknown }): string {
  const output = result.output;
  if (typeof output !== "object" || output === null) throw new Error("the retry tool returned no object");
  const prompt = (output as Record<string, unknown>).prompt;
  if (typeof prompt !== "string") throw new Error("the retry tool returned no prompt");
  return prompt;
}

/** Every issue must survive verbatim: string entries as-is, objects serialized. */
function issueText(issue: unknown): string {
  return typeof issue === "string" ? issue : JSON.stringify(issue);
}

describe("renderReviewFeedbackSection", () => {
  test("no issues renders no section", () => {
    expect(renderReviewFeedbackSection({ verdict: "needs_changes", issues: [] })).toBe("");
  });

  test("renders the heading, the resubmit contract and one numbered line per issue", () => {
    const issues = ["first issue", { message: "second issue" }];
    const section = renderReviewFeedbackSection({ verdict: "needs_changes", issues });

    const lines = section.split("\n");
    expect(lines[0]).toBe("## Review feedback (previous attempt)");
    const instruction = lines.join("\n");
    expect(instruction).toMatch(/address each one, or reject it explicitly with a reason, before you resubmit/i);
    expect(instruction).toMatch(/re-read this same list/i);
    expect(section).toContain("- 1. first issue");
    expect(section).toContain(`- 2. ${JSON.stringify({ message: "second issue" })}`);
  });
});

describe("swarm_spawn_retry carries the previous review feedback", () => {
  test("the retry spec carries the previous issues verbatim and equals the returned prompt", async () => {
    const rig = await createRig();
    await seedOriginalSpec(rig);
    await seedUnit(rig, {
      id: "unit-a",
      state: "CHANGES_REQUESTED",
      verdict: "needs_changes",
      feedback: JSON.stringify(TWELVE_ISSUES),
    });

    const result = await rig.retryTool.execute(retryArgs(), context());
    const prompt = promptOf(result);

    // The marker binds the worker session to the cell; it comes first, once.
    expect(prompt.startsWith(`<!-- swarmx:cell=${CELL}; epic=${EPIC} -->`)).toBe(true);
    expect(prompt.split("<!-- swarmx:cell=").length - 1).toBe(1);
    expect(prompt).toContain("## Review feedback (previous attempt)");
    for (const issue of TWELVE_ISSUES) {
      expect(prompt).toContain(`- ${TWELVE_ISSUES.indexOf(issue) + 1}. ${issueText(issue)}`);
    }
    // The original task body and the root cause still follow the section.
    expect(prompt).toContain(BACKEND_BODY);
    expect(prompt).toContain("## ROOT CAUSE");
    expect(prompt).toContain("TypeError: handler is not a function");

    const stored = await loadCellSpec(rig.db, CELL);
    expect(stored).not.toBeNull();
    // No post-hoc mutation: the stored prompt is the prompt the caller receives.
    expect(stored?.renderedPrompt).toBe(prompt);
    // The cell's own spec, waivers and ordering survive the retry.
    expect(stored?.spec).toEqual(ORIGINAL_SPEC);
    expect(stored?.waived).toEqual([{ dependencyId: "cell-dep", reason: "shipped earlier", at: 7 }]);
    expect(stored?.createdAt).toBe(11);

    const rows = await rig.db.query<{ count: number }>(
      "SELECT COUNT(cell_id) AS count FROM swarmx_cell_specs WHERE cell_id = ?",
      [CELL],
    );
    expect(rows.rows[0]?.count).toBe(1);
  });

  test("a retry with no stored feedback renders no section", async () => {
    const rig = await createRig();
    await seedOriginalSpec(rig);
    await seedUnit(rig, {
      id: "unit-b",
      state: "CHANGES_REQUESTED",
      verdict: "needs_changes",
      feedback: "null",
    });

    const prompt = promptOf(await rig.retryTool.execute(retryArgs({ attempt: 2 }), context()));

    // Two markers would make the dispatch gate refuse the prompt, so the marker
    // is prepended after stripping any marker the injected body already carried.
    expect(prompt.split("<!-- swarmx:cell=").length - 1).toBe(1);
    expect(prompt.startsWith(`<!-- swarmx:cell=${CELL}; epic=${EPIC} -->`)).toBe(true);
    expect(prompt).not.toContain("## Review feedback (previous attempt)");
    expect(prompt).toContain(BACKEND_BODY);
    const stored = await loadCellSpec(rig.db, CELL);
    expect(stored?.renderedPrompt).toBe(prompt);
  });

  test("an original prompt that already carries the marker yields exactly one", async () => {
    // The backend echoes the (marker-bearing) original prompt, as the real one does.
    const rig = await createRig(`<!-- swarmx:cell=${CELL}; epic=${EPIC} -->\n\nImplement the handler`);
    await seedOriginalSpec(rig);
    await seedUnit(rig, {
      id: "unit-marker",
      state: "CHANGES_REQUESTED",
      verdict: "needs_changes",
      feedback: JSON.stringify([{ message: "correction" }]),
    });

    const prompt = promptOf(
      await rig.retryTool.execute(
        retryArgs({ original_prompt: `<!-- swarmx:cell=${CELL}; epic=${EPIC} -->\n\nImplement the handler` }),
        context(),
      ),
    );

    expect(prompt.split("<!-- swarmx:cell=").length - 1).toBe(1);
    expect(prompt.startsWith(`<!-- swarmx:cell=${CELL}; epic=${EPIC} -->`)).toBe(true);
    expect(prompt).toContain("Implement the handler");
  });

  test("a second retry replaces the single row with the newest prompt", async () => {
    const rig = await createRig();
    await seedOriginalSpec(rig);
    await seedUnit(rig, {
      id: "unit-c",
      attempt: 1,
      state: "CHANGES_REQUESTED",
      verdict: "needs_changes",
      feedback: JSON.stringify([{ message: "first correction" }]),
    });
    const first = promptOf(await rig.retryTool.execute(retryArgs(), context()));
    expect(first).toContain("first correction");

    await seedUnit(rig, {
      id: "unit-d",
      attempt: 2,
      state: "CHANGES_REQUESTED",
      verdict: "needs_changes",
      feedback: JSON.stringify([{ message: "second correction" }]),
    });
    const second = promptOf(await rig.retryTool.execute(retryArgs({ attempt: 2 }), context()));

    expect(second).toContain("second correction");
    expect(second).not.toContain("first correction");
    const stored = await loadCellSpec(rig.db, CELL);
    expect(stored?.renderedPrompt).toBe(second);
    const units = await listUnits(rig.db, rig.missionPk);
    expect(units.filter((unit) => unit.cell_id === CELL)).toHaveLength(2);
    const mission = await getMission(rig.db, PROJECT, SESSION);
    expect(mission).not.toBeNull();
  });

  test("the newest attempt wins even when list order puts the old one last", async () => {
    const rig = await createRig();
    await seedOriginalSpec(rig);
    // The stale attempt is written last, so list order (created_at, id) ends on
    // it while attempt_no says it is older. The retry must read attempt 2.
    await seedUnit(rig, {
      id: "unit-attempt-2",
      attempt: 2,
      state: "CHANGES_REQUESTED",
      verdict: "needs_changes",
      feedback: JSON.stringify([{ message: "fresh correction" }]),
    });
    await seedUnit(rig, {
      id: "unit-attempt-1",
      attempt: 1,
      state: "CHANGES_REQUESTED",
      verdict: "needs_changes",
      feedback: JSON.stringify([{ message: "stale correction" }]),
    });

    const prompt = promptOf(await rig.retryTool.execute(retryArgs({ attempt: 3 }), context()));

    expect(prompt).toContain("fresh correction");
    expect(prompt).not.toContain("stale correction");
  });

  test("a feedback payload longer than the status bound still reaches the retry prompt in full", async () => {
    const longIssues = Array.from({ length: 12 }, (_, index) => ({
      file: `src/generated-${index}.ts`,
      line: index + 1,
      message: `correction ${index} `.repeat(20).trim(),
    }));
    expect(JSON.stringify(longIssues).length).toBeGreaterThan(REVIEW_FEEDBACK_MAX_CHARS);

    const rig = await createRig();
    await seedOriginalSpec(rig);
    await seedUnit(rig, {
      id: "unit-long-feedback",
      state: "CHANGES_REQUESTED",
      verdict: "needs_changes",
      feedback: JSON.stringify(longIssues),
    });

    const prompt = promptOf(await rig.retryTool.execute(retryArgs(), context()));

    // The retry worker must see every correction, not the status-view prefix.
    for (const [index, issue] of longIssues.entries()) {
      expect(prompt).toContain(`- ${index + 1}. ${issueText(issue)}`);
    }
    const bullets = prompt.split("\n").filter((line) => /^- \d+\. /.test(line));
    expect(bullets).toHaveLength(12);
    expect(prompt).not.toContain("issue(s) omitted");
  });

  test("the real double-encoded payload renders all twelve retry bullets", async () => {
    const rig = await createRig();
    await seedOriginalSpec(rig);
    await seedUnit(rig, {
      id: "unit-double-encoded",
      state: "CHANGES_REQUESTED",
      verdict: "needs_changes",
      feedback: JSON.stringify(JSON.stringify(TWELVE_ISSUES)),
    });

    const prompt = promptOf(await rig.retryTool.execute(retryArgs(), context()));

    expect(prompt).toContain("## Review feedback (previous attempt)");
    for (const [index, issue] of TWELVE_ISSUES.entries()) {
      expect(prompt).toContain(`- ${index + 1}. ${issueText(issue)}`);
    }
    const bullets = prompt.split("\n").filter((line) => /^- \d+\. /.test(line));
    expect(bullets).toHaveLength(12);
    // The unparsed shape would have rendered one JSON-string blob instead.
    expect(prompt).not.toContain('"[{\\"file\\"');
  });
});

describe("swarm_spawn_retry policy", () => {
  test("MAX_TRANSIENT_RETRIES is 3", () => {
    expect(MAX_TRANSIENT_RETRIES).toBe(3);
  });

  test("a contract failure is never retried", async () => {
    const rig = await createRig();
    await seedOriginalSpec(rig);
    await seedUnit(rig, { id: "unit-contract", state: "CHANGES_REQUESTED" });
    await expect(
      rig.retryTool.execute(
        retryArgs({ failure_reason: "swarmx dispatch refused [prompt_mismatch]" }),
        context(),
      ),
    ).rejects.toThrow(/never retried/);
  });

  test("an environment_blocked failure is never retried", async () => {
    const rig = await createRig();
    await seedOriginalSpec(rig);
    await seedUnit(rig, { id: "unit-env", state: "CHANGES_REQUESTED" });
    await expect(
      rig.retryTool.execute(retryArgs({ failure_reason: "HTTP 401 Unauthorized" }), context()),
    ).rejects.toThrow(/never retried/);
  });

  test("explicit failure_class contract is refused", async () => {
    const rig = await createRig();
    await seedOriginalSpec(rig);
    await seedUnit(rig, { id: "unit-class", state: "CHANGES_REQUESTED" });
    await expect(
      rig.retryTool.execute(retryArgs({ failure_class: "contract" }), context()),
    ).rejects.toThrow(/never retried/);
  });

  test("retry_count at the ceiling is refused", async () => {
    const rig = await createRig();
    await seedOriginalSpec(rig);
    await seedUnit(rig, { id: "unit-ceiling", state: "CHANGES_REQUESTED" });
    await expect(
      rig.retryTool.execute(retryArgs({ retry_count: MAX_TRANSIENT_RETRIES }), context()),
    ).rejects.toThrow(/MAX_TRANSIENT_RETRIES/);
  });

  test("attempt beyond the ceiling is refused", async () => {
    const rig = await createRig();
    await seedOriginalSpec(rig);
    await seedUnit(rig, { id: "unit-attempt", state: "CHANGES_REQUESTED" });
    await expect(
      rig.retryTool.execute(retryArgs({ attempt: MAX_TRANSIENT_RETRIES + 1 }), context()),
    ).rejects.toThrow(/MAX_TRANSIENT_RETRIES/);
  });

  test("a transient failure under the ceiling still retries", async () => {
    const rig = await createRig();
    await seedOriginalSpec(rig);
    await seedUnit(rig, { id: "unit-transient", state: "CHANGES_REQUESTED" });
    await expect(
      rig.retryTool.execute(
        retryArgs({ failure_reason: "HTTP 429 rate limited", retry_count: MAX_TRANSIENT_RETRIES - 1 }),
        context(),
      ),
    ).resolves.toBeDefined();
  });
});
