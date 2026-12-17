/**
 * Task 8 — review feedback surfaces in `swarm_status`, `swarm_mission_status`
 * and `next_actions`.
 *
 * In production a reviewer returned twelve blocking corrections; they lived
 * only in a `cell_closed.reason` payload and in the plan file, because
 * `review_feedback_json` was written but never read back. These tests pin the
 * read path: the parsed feedback on every per-cell view, the truncation bound,
 * and the first issue named by the retry advice.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createInMemorySwarmMailLibSQL, type DatabaseAdapter } from "swarm-mail";

import { createSwarmxPlugin } from "../src/index";
import { hiveFor } from "../src/hive-access";
import { asProjectPath } from "../src/project-path";
import { createMission } from "../src/workunit/mission";
import {
  REVIEW_FEEDBACK_MAX_CHARS,
  readReviewFeedback,
} from "../src/workunit/review-feedback";
import { renderReviewFeedbackSection } from "../src/workunit/review-feedback-section";
import type { WorkUnitState } from "../src/workunit/schema";
import { createFakeContext } from "./helpers";

const PROJECT = "proj";
const SESSION = "ses-1";
const UPDATED_AT = 1_234;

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

const databases: DatabaseAdapter[] = [];
const projects: string[] = [];
let rigCounter = 0;

afterEach(async () => {
  for (const db of databases.splice(0)) await db.close?.();
  for (const path of projects.splice(0)) await rm(path, { recursive: true, force: true });
});

interface ToolLike {
  execute(args: Record<string, unknown>, context: Record<string, unknown>): Promise<{ output?: unknown; content?: unknown }>;
}

interface Rig {
  readonly db: DatabaseAdapter;
  readonly projectPath: string;
  readonly statusTool: ToolLike;
  readonly missionStatusTool: ToolLike;
}

async function createRig(): Promise<Rig> {
  const swarmMail = await createInMemorySwarmMailLibSQL(`review-feedback-surface-${rigCounter++}`);
  const db = await swarmMail.getDatabase();
  databases.push(db);
  const projectPath = await mkdtemp(join(tmpdir(), "swarmx-review-feedback-"));
  projects.push(projectPath);
  const path = asProjectPath(projectPath)!;
  await hiveFor(db, path).runMigrations(path);

  const ctx = createFakeContext({ projectId: PROJECT, projectPath, agents: AGENTS });
  const plugin = createSwarmxPlugin({ workUnitDatabase: async () => db });
  await plugin.setup(ctx as never);
  // Let the startup drain settle before seeding missions; it must see none.
  await new Promise((resolve) => setTimeout(resolve, 20));

  const transform = ctx.captures.toolTransforms[0];
  if (transform === undefined) throw new Error("the plugin registered no tool transform");
  const editor = ctx.createEditor();
  transform(editor);
  const statusTool = editor.list().find((entry) => entry.name === "swarm_status");
  const missionStatusTool = editor.list().find((entry) => entry.name === "swarm_mission_status");
  if (statusTool === undefined) throw new Error("swarm_status is not registered");
  if (missionStatusTool === undefined) throw new Error("swarm_mission_status is not registered");
  return { db, projectPath, statusTool, missionStatusTool };
}

function context(sessionID = SESSION): Record<string, unknown> {
  return { sessionID, agent: "swarm/swarm-coordinator", messageID: "m", id: `call-${sessionID}` };
}

async function seedEpic(rig: Rig, titles: string[]): Promise<{ epicID: string; cellIDs: string[] }> {
  const path = asProjectPath(rig.projectPath)!;
  const hive = hiveFor(rig.db, path);
  const epic = await hive.createCell(path, { title: "epic", type: "epic" }, path);
  const cellIDs: string[] = [];
  for (const title of titles) {
    const cell = await hive.createCell(path, { title, type: "task", parent_id: epic.id }, path);
    cellIDs.push(cell.id);
  }
  return { epicID: epic.id, cellIDs };
}

async function seedUnit(
  rig: Rig,
  input: {
    id: string;
    missionPk: string;
    cellID: string;
    state: WorkUnitState;
    verdict?: string | null;
    feedback?: string | null;
  },
): Promise<void> {
  await rig.db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, worker_agent,
        review_verdict, review_feedback_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, 4, ?, ?, ?, 0, ?)`,
    [
      input.id,
      PROJECT,
      input.missionPk,
      `call-${input.id}`,
      input.cellID,
      `idem-${input.id}`,
      input.state,
      "swarm/swarm-worker",
      input.verdict ?? null,
      input.feedback ?? null,
      UPDATED_AT,
    ],
  );
}

async function seedMission(rig: Rig, epicID: string): Promise<string> {
  const mission = await createMission(rig.db, {
    project: PROJECT,
    sessionId: SESSION,
    missionId: "m1",
    allowNonCanonicalId: true,
    epicId: epicID,
    mode: "dev",
    budgetPolicy: { total: 10, perCellIterations: 2, workerShare: null, version: 1 },
  });
  return mission.id;
}

interface LegacyAgentRow {
  bead_id: string;
  review_feedback?: unknown;
}

interface MissionCellRow {
  cell_id: string;
  derived_status: string;
  review_feedback?: unknown;
  next_actions: Array<{ tool: string; args?: Record<string, unknown>; why: string }>;
}

interface MissionRow {
  cells?: MissionCellRow[];
  next_actions?: Array<{ tool: string; args?: Record<string, unknown>; why: string }>;
}

interface FeedbackView {
  verdict: string;
  issues: unknown[];
  at?: number;
}

function serializedLength(issues: readonly unknown[]): number {
  return JSON.stringify(issues).length;
}

describe("swarm_status exposes review feedback", () => {
  test("a needs_changes unit carries its twelve issues on the per-cell view", async () => {
    const rig = await createRig();
    const { epicID, cellIDs } = await seedEpic(rig, ["returned", "untouched"]);
    const missionPk = await seedMission(rig, epicID);
    await seedUnit(rig, {
      id: "unit-returned",
      missionPk,
      cellID: cellIDs[0]!,
      state: "CHANGES_REQUESTED",
      verdict: "needs_changes",
      feedback: JSON.stringify(TWELVE_ISSUES),
    });

    const result = await rig.statusTool.execute({ epic_id: epicID }, context());
    const agents = (result.output as { agents: LegacyAgentRow[] }).agents;
    const returned = agents.find((agent) => agent.bead_id === cellIDs[0]) as unknown as {
      review_feedback: FeedbackView | null;
    };
    const untouched = agents.find((agent) => agent.bead_id === cellIDs[1]) as unknown as {
      review_feedback: FeedbackView | null;
    };

    expect(returned.review_feedback).not.toBeNull();
    expect(returned.review_feedback?.verdict).toBe("needs_changes");
    expect(returned.review_feedback?.issues).toHaveLength(12);
    expect(returned.review_feedback?.at).toBe(UPDATED_AT);
    expect(serializedLength(returned.review_feedback?.issues ?? [])).toBeLessThanOrEqual(
      REVIEW_FEEDBACK_MAX_CHARS,
    );
    // The key is present even when the cell has no review at all.
    expect(untouched.review_feedback).toBeNull();
    expect("review_feedback" in untouched).toBe(true);
  });

  test("the real double-encoded production payload surfaces twelve issues", async () => {
    const rig = await createRig();
    const { epicID, cellIDs } = await seedEpic(rig, ["returned"]);
    const missionPk = await seedMission(rig, epicID);
    await seedUnit(rig, {
      id: "unit-double-encoded",
      missionPk,
      cellID: cellIDs[0]!,
      state: "CHANGES_REQUESTED",
      verdict: "needs_changes",
      feedback: JSON.stringify(JSON.stringify(TWELVE_ISSUES)),
    });

    const result = await rig.statusTool.execute({ epic_id: epicID }, context());
    const agents = (result.output as { agents: LegacyAgentRow[] }).agents;
    const returned = agents.find((agent) => agent.bead_id === cellIDs[0]) as unknown as {
      review_feedback: FeedbackView & { truncated: boolean };
    };

    expect(returned.review_feedback.issues).toHaveLength(12);
    expect(returned.review_feedback.issues).toEqual(TWELVE_ISSUES);
    expect(returned.review_feedback.truncated).toBe(false);
  });
});

describe("swarm_mission_status exposes review feedback and next actions", () => {
  test("the per-cell view carries the feedback and names the first issue", async () => {
    const rig = await createRig();
    const { epicID, cellIDs } = await seedEpic(rig, ["returned", "untouched"]);
    const missionPk = await seedMission(rig, epicID);
    await seedUnit(rig, {
      id: "unit-returned",
      missionPk,
      cellID: cellIDs[0]!,
      state: "CHANGES_REQUESTED",
      verdict: "needs_changes",
      feedback: JSON.stringify(TWELVE_ISSUES),
    });

    const result = await rig.missionStatusTool.execute({}, context());
    const row = (result.output as { missions: MissionRow[] }).missions.find(
      (candidate) => (candidate as { sessionID: string }).sessionID === SESSION,
    );
    if (row === undefined) throw new Error("no mission row for the current session");
    const returned = row.cells?.find((cell) => cell.cell_id === cellIDs[0]);
    const untouched = row.cells?.find((cell) => cell.cell_id === cellIDs[1]);
    if (returned === undefined) throw new Error("returned cell missing from the view");

    expect(returned.derived_status).toBe("needs_changes");
    expect(returned.review_feedback).toMatchObject({
      verdict: "needs_changes",
      at: UPDATED_AT,
    });
    expect((returned.review_feedback as FeedbackView).issues).toHaveLength(12);
    expect((returned.review_feedback as FeedbackView).issues[0]).toEqual(TWELVE_ISSUES[0]);

    expect(untouched?.review_feedback).toBeNull();
    expect("review_feedback" in (untouched as object)).toBe(true);

    // Per-cell advice names the first correction and keeps the cell argument.
    const retry = returned.next_actions.find((action) => action.tool === "swarm_spawn_retry");
    expect(retry?.args).toEqual({ cell_id: cellIDs[0] });
    expect(retry?.why).toContain(TWELVE_ISSUES[0]!.message);

    // Mission-level advice names it too.
    const missionRetry = row.next_actions?.find((action) => action.tool === "swarm_spawn_retry");
    expect(missionRetry?.args).toEqual({ cell_id: cellIDs[0] });
    expect(missionRetry?.why).toContain(TWELVE_ISSUES[0]!.message);
  });
});

describe("readReviewFeedback", () => {
  test("parses a bare array payload", () => {
    const feedback = readReviewFeedback({
      review_verdict: "needs_changes",
      review_feedback_json: JSON.stringify(TWELVE_ISSUES),
      updated_at: UPDATED_AT,
    });
    expect(feedback).toEqual({
      verdict: "needs_changes",
      issues: TWELVE_ISSUES,
      truncated: false,
      at: UPDATED_AT,
    });
  });

  test("unwraps the production double-encoded payload into its twelve issues", () => {
    const feedback = readReviewFeedback({
      review_verdict: "needs_changes",
      // How the tool schema + canonicalJson really store it: a JSON string of
      // a JSON array, i.e. `"\"[{...}]\""`.
      review_feedback_json: JSON.stringify(JSON.stringify(TWELVE_ISSUES)),
      updated_at: UPDATED_AT,
    });
    expect(feedback?.issues).toHaveLength(12);
    expect(feedback?.issues).toEqual(TWELVE_ISSUES);
    expect(feedback?.truncated).toBe(false);
    expect(feedback?.dropped_count).toBeUndefined();
  });

  test("unwraps a double-encoded { issues: [...] } payload", () => {
    const issues = TWELVE_ISSUES.slice(0, 2);
    const feedback = readReviewFeedback({
      review_verdict: "needs_changes",
      review_feedback_json: JSON.stringify(JSON.stringify({ issues })),
    });
    expect(feedback?.issues).toEqual(issues);
  });

  test("parses an { issues: [...] } object payload", () => {
    const issues = TWELVE_ISSUES.slice(0, 2);
    const feedback = readReviewFeedback({
      review_verdict: "needs_changes",
      review_feedback_json: JSON.stringify({ issues }),
    });
    expect(feedback?.issues).toEqual(issues);
    expect(feedback?.at).toBeUndefined();
  });

  test("treats the literal null payload and the null column as no feedback", () => {
    expect(
      readReviewFeedback({ review_verdict: "needs_changes", review_feedback_json: "null" }),
    ).toEqual({ verdict: "needs_changes", issues: [], truncated: false });
    expect(readReviewFeedback({ review_verdict: null, review_feedback_json: "null" })).toBeNull();
    expect(readReviewFeedback({ review_verdict: null, review_feedback_json: null })).toBeNull();
  });

  test("keeps a malformed payload as one textual issue instead of dropping it", () => {
    const feedback = readReviewFeedback({
      review_verdict: "needs_changes",
      review_feedback_json: "{not json",
    });
    expect(feedback).toEqual({ verdict: "needs_changes", issues: ["{not json"], truncated: false });
  });

  test("a feedback payload without a verdict still surfaces the issues", () => {
    const feedback = readReviewFeedback({
      review_verdict: null,
      review_feedback_json: JSON.stringify([{ message: "orphan" }]),
    });
    expect(feedback?.verdict).toBe("unknown");
    expect(feedback?.issues).toHaveLength(1);
  });
});

describe("feedback truncation", () => {
  test("keeps a prefix of a long payload under the 2000 character bound", () => {
    const longIssues = Array.from({ length: 12 }, (_, index) => ({
      file: `src/generated-${index}.ts`,
      message: `correction ${index} `.repeat(20).trim(),
    }));
    expect(JSON.stringify(longIssues).length).toBeGreaterThan(REVIEW_FEEDBACK_MAX_CHARS);

    const feedback = readReviewFeedback({
      review_verdict: "needs_changes",
      review_feedback_json: JSON.stringify(longIssues),
    });
    const issues = feedback?.issues ?? [];

    expect(issues.length).toBeGreaterThan(0);
    expect(issues.length).toBeLessThan(longIssues.length);
    expect(issues[0]).toEqual(longIssues[0]);
    expect(serializedLength(issues)).toBeLessThanOrEqual(REVIEW_FEEDBACK_MAX_CHARS);
    // Truncation is reported, not silent.
    expect(feedback?.truncated).toBe(true);
    expect(feedback?.dropped_count).toBe(longIssues.length - issues.length);
  });

  test("a double-encoded long payload is cut at issue boundaries, never mid-array", () => {
    const longIssues = Array.from({ length: 12 }, (_, index) => ({
      file: `src/generated-${index}.ts`,
      message: `correction ${index} `.repeat(20).trim(),
    }));
    const feedback = readReviewFeedback({
      review_verdict: "needs_changes",
      review_feedback_json: JSON.stringify(JSON.stringify(longIssues)),
    });
    const issues = feedback?.issues ?? [];

    expect(issues.length).toBeGreaterThan(0);
    expect(issues.length).toBeLessThan(longIssues.length);
    // Kept issues stay whole objects: the old one-string result was the bug.
    for (const [index, issue] of issues.entries()) expect(issue).toEqual(longIssues[index]);
    expect(feedback?.truncated).toBe(true);
    expect(feedback?.dropped_count).toBe(longIssues.length - issues.length);
    expect(serializedLength(issues)).toBeLessThanOrEqual(REVIEW_FEEDBACK_MAX_CHARS);
  });

  test("the unbounded read keeps every issue past the status bound", () => {
    const longIssues = Array.from({ length: 12 }, (_, index) => ({
      file: `src/generated-${index}.ts`,
      message: `correction ${index} `.repeat(20).trim(),
    }));
    expect(JSON.stringify(longIssues).length).toBeGreaterThan(REVIEW_FEEDBACK_MAX_CHARS);

    const feedback = readReviewFeedback(
      {
        review_verdict: "needs_changes",
        review_feedback_json: JSON.stringify(longIssues),
      },
      { maxChars: null },
    );

    expect(feedback?.issues).toEqual(longIssues);
    expect(feedback?.truncated).toBe(false);
    expect(feedback?.dropped_count).toBeUndefined();
  });

  test("a single oversized issue collapses to its serialized prefix, not to nothing", () => {
    const oversized = [{ file: "src/huge.ts", message: "x".repeat(5_000) }];
    const feedback = readReviewFeedback({
      review_verdict: "needs_changes",
      review_feedback_json: JSON.stringify(oversized),
    });
    const issues = feedback?.issues ?? [];

    expect(issues).toHaveLength(1);
    expect(typeof issues[0]).toBe("string");
    expect((issues[0] as string).startsWith('[{"file":"src/huge.ts"')).toBe(true);
    expect(serializedLength(issues)).toBeLessThanOrEqual(REVIEW_FEEDBACK_MAX_CHARS);
    expect(feedback?.truncated).toBe(true);
  });
});

describe("renderReviewFeedbackSection omission notice", () => {
  test("signals how many issues the status bound dropped", () => {
    const section = renderReviewFeedbackSection({
      verdict: "needs_changes",
      issues: [{ message: "kept" }],
      dropped_count: 3,
    });

    expect(section).toContain("- 1. ");
    expect(section).toContain("3 issue(s) omitted");
  });

  test("omits the notice when no issue was dropped", () => {
    const section = renderReviewFeedbackSection({
      verdict: "needs_changes",
      issues: [{ message: "kept" }],
    });

    expect(section).not.toContain("issue(s) omitted");
  });
});
