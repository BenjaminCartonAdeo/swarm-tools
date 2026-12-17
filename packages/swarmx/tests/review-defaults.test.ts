/**
 * Task 14 — `swarm_review` defaults its file list from the worker evidence and
 * `swarm_review_feedback` defaults the worker identity from the bound unit.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";

import { createSwarmxPlugin } from "../src/index";
import type { SessionEvent } from "../src/session-events";
import { createMission } from "../src/workunit/mission";
import { createFakeContext } from "./helpers";

const PROJECT = "proj";
const SESSION = "ses-1";
const WORKER_AGENT = "swarm/swarm-worker";

const AGENTS = [
  { id: "swarm/swarm-coordinator", name: "swarm-coordinator", mode: "primary" as const, hidden: false, permissions: [] },
  { id: WORKER_AGENT, name: "swarm-worker", mode: "subagent" as const, hidden: false, permissions: [] },
];

const databases: DatabaseAdapter[] = [];
const projects: string[] = [];

afterEach(async () => {
  for (const db of databases.splice(0)) await db.close?.();
  for (const path of projects.splice(0)) await rm(path, { recursive: true, force: true });
});

interface Call {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

interface Rig {
  readonly db: DatabaseAdapter;
  readonly projectPath: string;
  readonly calls: Call[];
  readonly events: SessionEvent[];
  readonly review: { execute(args: Record<string, unknown>, context: Record<string, unknown>): Promise<{ output?: unknown }> };
  readonly feedback: { execute(args: Record<string, unknown>, context: Record<string, unknown>): Promise<{ output?: unknown }> };
}

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
}

function scopedReviewPayload(files: readonly string[], noDiff = false): Record<string, unknown> {
  const diff = noDiff
    ? "(no diff available)"
    : files
        .map((file) => [`diff --git a/${file} b/${file}`, "@@ -1 +1 @@", "-old", "+new"].join("\n"))
        .join("\n");
  return {
    review_prompt: [
      "## Files Modified",
      ...files.map((file) => `- \`${file}\``),
      "",
      "## Code Changes",
      "```diff",
      diff,
      "```",
      "",
      "## Review Criteria",
    ].join("\n"),
    context: { files_touched: files },
  };
}

async function createProject(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "swarmx-review-defaults-")));
  projects.push(path);
  await writeFile(join(path, "src-a.ts"), "export const a = 1;\n");
  await writeFile(join(path, "guide.md"), "# Guide\n");
  git(path, "init", "-q");
  git(path, "add", ".");
  git(path, "commit", "-q", "-m", "init");
  await writeFile(join(path, "src-a.ts"), "export const a = 2;\n");
  await writeFile(join(path, "guide.md"), "# Guide v2\n");
  return path;
}

async function createRig(
  evidenceFiles: readonly string[],
  options: { noDiff?: boolean; verification?: unknown } = {},
): Promise<Rig> {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  databases.push(db);
  const projectPath = await createProject();
  const calls: Call[] = [];
  const events: SessionEvent[] = [];
  const hive = new Map<string, { status: string; completion_operation_id?: string }>();

  const ctx = createFakeContext({ projectId: PROJECT, projectPath, agents: AGENTS });
  const plugin = createSwarmxPlugin({
    workUnitDatabase: async () => db,
    runtime: {
      sessionEvents: (event) => {
        events.push(event);
      },
      runTool: async (name, args) => {
        calls.push({ name, args: args as Record<string, unknown> });
        if (name === "swarm_review") {
          const files = Array.isArray(args.files_touched) ? (args.files_touched as string[]) : [];
          return scopedReviewPayload(files, options.noDiff === true);
        }
        if (name === "swarm_complete") {
          const cell = String(args.bead_id);
          hive.set(cell, { status: "closed", completion_operation_id: String(args.operation_id) });
          return { success: true };
        }
        return { ok: true };
      },
    },
    workUnitEffectPorts: (_runtime, fallback) => ({
      ...fallback(),
      readHiveCell: async (_projectPath, cellId) => {
        const cell = hive.get(cellId) ?? { status: "open" };
        return {
          status: cell.status,
          ...(cell.completion_operation_id === undefined
            ? {}
            : { completionOperationId: cell.completion_operation_id }),
        };
      },
    }),
  });
  await plugin.setup(ctx as never);
  // Let the startup drain settle before the mission exists.
  await new Promise((resolve) => setTimeout(resolve, 20));

  const mission = await createMission(db, {
    project: PROJECT,
    sessionId: SESSION,
    missionId: "m1",
    allowNonCanonicalId: true,
    epicId: "epic-1",
    mode: "dev",
    budgetPolicy: { total: 10, perCellIterations: 2, workerShare: null, version: 1 },
  });
  const evidence = {
    filesTouched: [...evidenceFiles],
    summary: "Completed cell-a.",
    startTime: 1,
    projectPath,
    epicID: "epic-1",
    workerAgentName: WORKER_AGENT,
    ...(options.verification === undefined ? {} : { verification: options.verification }),
  };
  await db.query(
    `INSERT INTO swarmx_work_units
       (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, worker_agent,
        worker_session, evidence_json, created_at, updated_at)
     VALUES ('unit-1', ?, ?, 'call-a', 'cell-a', 'idem-a', 1, 'SUBMITTED', 4, ?, 'ses-worker', ?, 0, 0)`,
    [PROJECT, mission.id, WORKER_AGENT, JSON.stringify(evidence)],
  );

  const transform = ctx.captures.toolTransforms[0];
  if (transform === undefined) throw new Error("the plugin registered no tool transform");
  const editor = ctx.createEditor();
  transform(editor);
  const review = editor.list().find((entry) => entry.name === "swarm_review");
  const feedback = editor.list().find((entry) => entry.name === "swarm_review_feedback");
  if (review === undefined || feedback === undefined) throw new Error("review tools are not registered");
  return { db, projectPath, calls, events, review, feedback };
}

function context(): Record<string, unknown> {
  return { sessionID: SESSION, agent: "swarm/swarm-coordinator", messageID: "m", id: "call-review" };
}

async function unitState(db: DatabaseAdapter): Promise<string | undefined> {
  const result = await db.query("SELECT state FROM swarmx_work_units WHERE id = 'unit-1'");
  return (result.rows[0] as { state?: string } | undefined)?.state;
}

describe("swarm_review defaults", () => {
  test("approval without files_touched or worker_id uses the ledger", async () => {
    const rig = await createRig(["guide.md"]);

    const review = await rig.review.execute(
      { project_key: rig.projectPath, epic_id: "epic-1", task_id: "cell-a" },
      context(),
    );
    expect((review.output as { warnings?: string[] }).warnings).toBeUndefined();
    const reviewCall = rig.calls.filter((call) => call.name === "swarm_review").at(-1);
    expect(reviewCall?.args.files_touched).toEqual(["guide.md"]);
    expect(await unitState(rig.db)).toBe("IN_REVIEW");

    const feedback = await rig.feedback.execute(
      { project_key: rig.projectPath, task_id: "cell-a", status: "approved", summary: "reviewed" },
      context(),
    );
    expect(feedback.output).toMatchObject({ unit_state: "DONE" });
    const effect = await rig.db.query(
      "SELECT request_json FROM swarmx_effects WHERE unit_id = 'unit-1' AND kind = 'backend_complete'",
    );
    const request = JSON.parse(String((effect.rows[0] as { request_json: string }).request_json)) as Record<string, unknown>;
    expect(request.agent_name).toBe(WORKER_AGENT);
    expect(request.files_touched).toEqual(["guide.md"]);
    expect(request.skip_verification).toBe(true);
  });

  test("an explicit differing files_touched is honoured with a warning", async () => {
    const rig = await createRig(["guide.md"]);

    const review = await rig.review.execute(
      { project_key: rig.projectPath, epic_id: "epic-1", task_id: "cell-a", files_touched: ["src-a.ts"] },
      context(),
    );
    const warnings = (review.output as { warnings?: string[] }).warnings ?? [];
    expect(warnings[0]).toContain("files_touched differs from the worker evidence");
    const reviewCall = rig.calls.filter((call) => call.name === "swarm_review").at(-1);
    expect(reviewCall?.args.files_touched).toEqual(["src-a.ts"]);
    // Diverging from the evidence is honoured for the diff but not recorded.
    expect(await unitState(rig.db)).toBe("SUBMITTED");
  });

  test("a new file with no git diff is reviewed but cannot be approved without a receipt", async () => {
    const rig = await createRig(["new-file.mjs"], { noDiff: true });
    // New files have no diff to show; the checker accepts them when they exist.
    await writeFile(join(rig.projectPath, "new-file.mjs"), "export {};\n");

    const review = await rig.review.execute(
      { project_key: rig.projectPath, epic_id: "epic-1", task_id: "cell-a" },
      context(),
    );

    expect(review.output).toBeDefined();
    expect(await unitState(rig.db)).toBe("IN_REVIEW");

    // Empty diff cannot be approved without an explicit verification receipt,
    // even when the declared files are doc-only or the verdict is explicit.
    await expect(
      rig.feedback.execute(
        { project_key: rig.projectPath, task_id: "cell-a", status: "unverifiable", verdict: "approved", summary: "reviewed" },
        context(),
      ),
    ).rejects.toThrow(/completion verification receipt is required before review approval/);
    expect(await unitState(rig.db)).toBe("IN_REVIEW");
  });

  test("an empty diff with an explicit verification receipt is approvable", async () => {
    const verification = {
      passed: true,
      summary: "Worker verification passed",
      recordedAt: Date.now(),
      steps: [{ name: "test", passed: true, command: "bun test", exitCode: 0, output: "ok" }],
    };
    const rig = await createRig(["new-file.mjs"], { noDiff: true, verification });
    await writeFile(join(rig.projectPath, "new-file.mjs"), "export {};\n");

    await rig.review.execute(
      { project_key: rig.projectPath, epic_id: "epic-1", task_id: "cell-a" },
      context(),
    );
    expect(await unitState(rig.db)).toBe("IN_REVIEW");

    const feedback = await rig.feedback.execute(
      { project_key: rig.projectPath, task_id: "cell-a", status: "approved", summary: "reviewed" },
      context(),
    );
    expect(feedback.output).toMatchObject({ unit_state: "DONE", verdict: "approved" });
  });

  test("a mismatching explicit worker_id is refused", async () => {
    const rig = await createRig(["guide.md"]);
    await rig.review.execute(
      { project_key: rig.projectPath, epic_id: "epic-1", task_id: "cell-a" },
      context(),
    );

    await expect(
      rig.feedback.execute(
        { project_key: rig.projectPath, task_id: "cell-a", worker_id: "intruder", status: "approved", summary: "x" },
        context(),
      ),
    ).rejects.toThrow(/complete scoped review receipt/);
  });

  test("a bare unverifiable review requests changes instead of approving", async () => {
    const rig = await createRig(["guide.md"]);
    await rig.review.execute(
      { project_key: rig.projectPath, epic_id: "epic-1", task_id: "cell-a" },
      context(),
    );

    const feedback = await rig.feedback.execute(
      {
        project_key: rig.projectPath,
        task_id: "cell-a",
        status: "unverifiable",
        summary: "cannot verify",
        issues: JSON.stringify([{ message: "cannot verify the documents" }]),
      },
      context(),
    );

    expect(feedback.output).toMatchObject({ unit_state: "CHANGES_REQUESTED", verdict: "needs_changes" });
    expect(rig.events).toContainEqual(expect.objectContaining({
      event_type: "DECISION",
      decision_type: "review_needs_changes",
      payload: expect.objectContaining({ verdict: "needs_changes" }),
    }));
    const row = (await rig.db.query(
      "SELECT review_verdict, review_feedback_json FROM swarmx_work_units WHERE id = 'unit-1'",
    )).rows[0] as { review_verdict?: string; review_feedback_json?: string | null };
    expect(row.review_verdict).toBe("needs_changes");
    expect(row.review_feedback_json).not.toBeNull();
    const effect = await rig.db.query(
      "SELECT request_json FROM swarmx_effects WHERE unit_id = 'unit-1' AND kind = 'backend_feedback'",
    );
    const request = JSON.parse(String((effect.rows[0] as { request_json: string }).request_json)) as Record<string, unknown>;
    expect(request).toMatchObject({ status: "needs_changes" });
    expect(String(request.issues)).toContain("cannot verify");
  });

  test("an explicit approved verdict approves a doc-only review without a receipt", async () => {
    const rig = await createRig(["guide.md"]);
    await rig.review.execute(
      { project_key: rig.projectPath, epic_id: "epic-1", task_id: "cell-a" },
      context(),
    );

    const feedback = await rig.feedback.execute(
      { project_key: rig.projectPath, task_id: "cell-a", status: "unverifiable", verdict: "approved", summary: "reviewed" },
      context(),
    );

    expect(feedback.output).toMatchObject({
      unit_state: "DONE",
      verdict: "approved",
      approval_evidence: { status: "approved" },
    });
    expect(rig.events).toContainEqual(expect.objectContaining({
      event_type: "DECISION",
      decision_type: "review_approved",
      payload: expect.objectContaining({ verdict: "approved" }),
    }));
    const row = (await rig.db.query(
      "SELECT review_verdict, verification_receipt_json FROM swarmx_work_units WHERE id = 'unit-1'",
    )).rows[0] as { review_verdict?: string; verification_receipt_json?: string | null };
    expect(row).toMatchObject({ review_verdict: "approved", verification_receipt_json: null });
  });

  test("an explicit rejected verdict emits review_rejected", async () => {
    const rig = await createRig(["guide.md"]);
    await rig.review.execute(
      { project_key: rig.projectPath, epic_id: "epic-1", task_id: "cell-a" },
      context(),
    );

    const feedback = await rig.feedback.execute(
      { project_key: rig.projectPath, task_id: "cell-a", status: "needs_changes", verdict: "rejected", summary: "declined", reason: "unsafe" },
      context(),
    );

    expect(feedback.output).toMatchObject({ unit_state: "REJECTED", verdict: "rejected" });
    expect(rig.events).toContainEqual(expect.objectContaining({
      event_type: "DECISION",
      decision_type: "review_rejected",
      payload: expect.objectContaining({ verdict: "rejected" }),
    }));
  });
});
