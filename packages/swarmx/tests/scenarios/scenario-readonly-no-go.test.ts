/**
 * Pins the observed read-only NO-GO mission (Task 10): one mission, five
 * read-only cells, one reviewer that cannot verify the work, twelve blocking
 * issues, a retry that must carry them, an abandon that must persist its
 * reason, and a second start that must be refused while the first is OPEN.
 *
 * This is the acceptance gate for Tasks 1-9: every assertion below maps to a
 * defect fixed on that branch. Do not weaken an assertion to make it pass —
 * a failure means the corresponding task is incomplete.
 */
import { describe, expect, test } from "bun:test";
import { listUnits } from "../../src/workunit/mission";
import { saveDraft } from "../../src/workunit/drafts";
import {
  cellPrompt,
  createScenario,
  scenarioInternals,
  scenarioOutput,
  type Scenario,
  type ScenarioInternals,
} from "./driver";

const PROJECT_KEY = "/tmp/swarmx-scenario";
const REASON = "NO-GO: read-only outputs carry no verifiable evidence";
const REVIEW_FEEDBACK_HEADING = "## Review feedback";

/** The twelve blocking corrections the reviewer recorded. */
const ISSUES = Array.from(
  { length: 12 },
  (_, index) => `blocker ${index + 1}: read-only evidence missing`,
);

/** What the retry backend returns before the plugin prepends the feedback. */
const RETRY_BACKEND_BODY = "Re-audit the target API read-only and cite each claim.";

interface StartOutput {
  status: string;
  cells: Array<{ key: string; cell_id: string; agent: string }>;
  mission: { mission_id: string; epic_id: string };
  summary: string;
  next_actions: Array<{ tool: string }>;
}

interface CompletionOutput {
  success: boolean;
  status: string;
  bead_id: string;
  files_touched: string[];
  [key: string]: unknown;
}

interface PendingDraft {
  project: string;
  session_id: string;
  hash: string;
  draft_json: string;
  created_at: number;
}

interface StatusOutput {
  agents: Array<{
    bead_id: string;
    derived_status: string;
    files: string[];
    review_feedback: { verdict: string; issues: unknown[] } | null;
  }>;
}

type UnitRow = Awaited<ReturnType<typeof listUnits>>[number];

interface NoGoMissionFixture {
  scenario: Scenario;
  internals: ScenarioInternals;
  draft: StartOutput & { hash?: string };
  pendingDraft: PendingDraft;
  created: StartOutput;
  submitted: CompletionOutput;
  audited: { key: string; cell_id: string; agent: string };
  missionPk: string;
  epic: string;
}

interface ReviewedNoGoMissionFixture extends NoGoMissionFixture {
  feedback: { unit_state: string; verdict: string };
  requisitioned: UnitRow;
  view: StatusOutput["agents"][number];
}

/**
 * Drafts the second mission before mission A exists: a draft *started* while A
 * is OPEN is refused by the pre-existing draft guard. Creating A deletes the
 * pending draft, so it is captured and restored by the mission guard test to
 * reach the confirm-time guard (Task 5) rather than the draft-time one.
 */
async function draftOtherMission(scenario: Scenario): Promise<{
  draft: StartOutput & { hash?: string };
  pendingDraft: PendingDraft;
}> {
  const draft = scenarioOutput<StartOutput & { hash?: string }>(
    await scenario.call("swarm_start_mission", {
      task: "SPOM-OTHER",
      cells: [
        {
          key: "other-research",
          title: "Other audit",
          description: "A different epic",
          files: [],
          kind: "research",
          agent: "swarm-researcher",
        },
      ],
    }),
  );
  const internals = scenarioInternals(scenario);
  const pendingDrafts = await internals.db.query<PendingDraft>(
    "SELECT project, session_id, hash, draft_json, created_at FROM swarmx_mission_drafts",
  );
  const pendingDraft = pendingDrafts.rows[0];
  if (pendingDraft === undefined) throw new Error("the tool persisted no mission draft");
  return { draft, pendingDraft };
}

/** Creates a scenario, drafts SPOM-OTHER, starts mission A and submits its first read-only cell. */
async function createNoGoMission(): Promise<NoGoMissionFixture> {
  const scenario = await createScenario({
    cliScript: {
      swarm_spawn_retry: { stdout: { prompt: RETRY_BACKEND_BODY } },
    },
  });
  const { draft, pendingDraft } = await draftOtherMission(scenario);
  const created = scenarioOutput<StartOutput>(
    await scenario.call("swarm_start_mission", {
      raw_args: "--auto",
      task: "SPOM-5988",
      cells: Array.from({ length: 5 }, (_, index) => ({
        key: `research-${index + 1}`,
        title: `Read-only audit ${index + 1}`,
        description: "Collect evidence without touching the repository",
        files: [],
        kind: "research",
        agent: "swarm-researcher",
      })),
    }),
  );
  const internals = scenarioInternals(scenario);
  const audited = created.cells[0]!;
  const epic = created.mission.epic_id;

  await scenario.dispatch({
    agent: audited.agent,
    description: "Read-only audit 1",
    prompt: await cellPrompt(scenario, audited.cell_id),
  });
  const submitted = scenarioOutput<CompletionOutput>(
    await scenario.workerSubmit(`research-1`, {
      files_touched: [],
      summary: "Audited the target API; no file changed.",
    }),
  );
  const missionPk = await internals.missionPk();
  return { scenario, internals, draft, pendingDraft, created, submitted, audited, missionPk, epic };
}

/** Runs an unverifiable review on the audited cell and reads back every surface. */
async function reviewAsUnverifiable(
  mission: NoGoMissionFixture,
): Promise<ReviewedNoGoMissionFixture> {
  const { scenario, internals, audited, epic, missionPk } = mission;
  await scenario.call("swarm_review", {
    project_key: PROJECT_KEY,
    epic_id: epic,
    task_id: audited.cell_id,
  });
  const feedback = scenarioOutput<{ unit_state: string; verdict: string }>(
    await scenario.call("swarm_review_feedback", {
      project_key: PROJECT_KEY,
      task_id: audited.cell_id,
      status: "unverifiable",
      issues: ISSUES,
    }),
  );
  const requisitioned = (await listUnits(internals.db, missionPk)).find(
    (unit) => unit.cell_id === audited.cell_id,
  )!;
  const status = scenarioOutput<StatusOutput>(
    await scenario.call("swarm_status", { epic_id: epic }),
  );
  const view = status.agents.find((agent) => agent.bead_id === audited.cell_id)!;
  return { ...mission, feedback, requisitioned, view };
}

describe("read-only NO-GO mission", () => {
  test("starts five read-only cells and accepts a fileless submission", async () => {
    const { created, submitted } = await createNoGoMission();
    expect(created.status).toBe("created");
    expect(created.cells).toHaveLength(5);
    expect(submitted.status).toBe("pending_review");
  });

  test("an unverifiable review resolves to needs_changes and exposes all twelve issues", async () => {
    const { feedback, requisitioned, view } = await reviewAsUnverifiable(await createNoGoMission());

    // 1. An unverifiable review resolves to needs_changes and the unit is
    //    CHANGES_REQUESTED — never DONE.
    expect(feedback.verdict).toBe("needs_changes");
    expect(feedback.unit_state).toBe("CHANGES_REQUESTED");
    expect(feedback.unit_state).not.toBe("DONE");
    expect(requisitioned.state).toBe("CHANGES_REQUESTED");
    expect(requisitioned.review_verdict).toBe("needs_changes");

    // 2. swarm_status exposes all twelve issues on the per-cell view.
    expect(view.derived_status).toBe("needs_changes");
    expect(view.review_feedback).not.toBeNull();
    expect(view.review_feedback?.verdict).toBe("needs_changes");
    expect(view.review_feedback?.issues).toHaveLength(12);
    expect(view.review_feedback?.issues).toEqual(ISSUES);
  });

  test("a read-only completion carries no files and no commit attribution", async () => {
    const mission = await createNoGoMission();
    const { submitted } = mission;
    const { requisitioned, view } = await reviewAsUnverifiable(mission);

    // 5. No commit is attributed to the read-only completion. swarmx's completion
    //    contract (tool output and stored unit evidence) carries no commit field
    //    and no file, so a read-only cell cannot claim a landed change.
    //    Task 6's actual gate is the plugin-side outcome test for `GitCommitInfo`;
    //    do not import it here (cross-package dependency).
    expect(submitted.files_touched).toEqual([]);
    expect(Object.hasOwn(submitted, "commit")).toBe(false);
    const evidence = JSON.parse(String(requisitioned.evidence_json)) as {
      filesTouched?: unknown[];
      [key: string]: unknown;
    };
    expect(evidence.filesTouched).toEqual([]);
    expect(Object.hasOwn(evidence, "commit")).toBe(false);
    expect(view.files).toEqual([]);
  });

  test("retry prompt carries every issue and matches the frozen spec", async () => {
    const { scenario, audited, epic } = await reviewAsUnverifiable(await createNoGoMission());

    // 3. The retry prompt carries the feedback heading and every issue, and the
    //    spec frozen before dispatch is byte-identical to the returned prompt.
    const retry = scenarioOutput<{ prompt: string }>(
      await scenario.call("swarm_spawn_retry", {
        project_key: PROJECT_KEY,
        bead_id: audited.cell_id,
        epic_id: epic,
        original_prompt: "Audit the target API read-only.",
        attempt: 2,
        files: [],
        failure_reason: "the review could not verify a read-only completion",
      }),
    );
    expect(retry.prompt).toContain(REVIEW_FEEDBACK_HEADING);
    for (const [index, issue] of ISSUES.entries()) {
      expect(retry.prompt).toContain(`- ${index + 1}. ${issue}`);
    }
    const storedPrompt = await cellPrompt(scenario, audited.cell_id);
    expect(storedPrompt).toBe(retry.prompt);
    expect(storedPrompt).toContain(REVIEW_FEEDBACK_HEADING);
    expect(storedPrompt).toContain(ISSUES[0]!);
  });

  test("abandon persists the NO-GO reason, actor and timestamp", async () => {
    const { scenario, internals, missionPk } = await reviewAsUnverifiable(await createNoGoMission());

    // 4. swarm_finish accepts abandon with a reason and persists it.
    const finished = scenarioOutput<{ finished: boolean; state: string }>(
      await scenario.call("swarm_finish", { abandon: true, reason: REASON }),
    );
    expect(finished.finished).toBe(true);
    expect(finished.state).not.toBe("OPEN");
    const missionRow = await internals.db.query<{ meta_json: string | null }>(
      "SELECT meta_json FROM swarmx_missions WHERE id = ?",
      [missionPk],
    );
    const meta = JSON.parse(String(missionRow.rows[0]?.meta_json)) as {
      cancel?: { reason?: string; actor?: string; at?: number };
    };
    expect(meta.cancel?.reason).toBe(REASON);
    expect(meta.cancel?.actor).toBe(internals.sessionID);
    expect(typeof meta.cancel?.at).toBe("number");
  });

  test("a second start is refused while the NO-GO mission is OPEN", async () => {
    const { scenario, internals, draft, pendingDraft, created, missionPk } =
      await createNoGoMission();
    expect(typeof draft.hash).toBe("string");

    // 6 (call recorded here, asserted below): a second mission for a different
    //    epic is refused while the first one is still OPEN.
    const stateBeforeSecondStart = await missionState(internals.db, missionPk);
    const refused = scenarioOutput<StartOutput>(
      await scenario.call("swarm_start_mission", {
        raw_args: "--auto",
        task: "SPOM-OTHER",
        cells: [
          {
            key: "other-research",
            title: "Other audit",
            description: "A different epic",
            files: [],
            kind: "research",
            agent: "swarm-researcher",
          },
        ],
      }),
    );

    // Creating A deleted the captured draft; restore it so the confirmation
    // reaches the confirm-time guard while A is OPEN.
    await saveDraft(internals.db, {
      project: pendingDraft.project,
      sessionId: pendingDraft.session_id,
      hash: pendingDraft.hash,
      draft: JSON.parse(pendingDraft.draft_json) as unknown,
      createdAt: Number(pendingDraft.created_at),
    });

    // 6b. Confirming the pending draft while A is OPEN is refused by the
    //     confirm-time guard (not the --auto draft guard above).
    const confirmConflict = await scenario
      .call("swarm_start_mission", {
        confirm: pendingDraft.hash,
        decisions: {
          "other-research": {
            agent: "swarm-researcher",
            reason: "the only cell is a research audit",
          },
        },
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(confirmConflict).toBeInstanceOf(Error);
    const conflictMessage = (confirmConflict as Error).message;
    expect(conflictMessage).toMatch(/OPEN mission/);
    expect(conflictMessage).toContain(created.mission.mission_id);
    expect(conflictMessage).toContain("swarm_finish");

    // 6. The second start was refused while the first mission was OPEN.
    expect(stateBeforeSecondStart).toBe("OPEN");
    expect(refused.status).toBe("invalid");
    expect(refused.summary).toMatch(/OPEN mission/);
    expect(refused.summary).toContain("finish");
    expect(refused.next_actions.some((action) => action.tool === "swarm_finish")).toBe(true);
  });
});

async function missionState(
  db: ReturnType<typeof scenarioInternals>["db"],
  missionPk: string,
): Promise<string> {
  const row = await db.query<{ state: string }>(
    "SELECT state FROM swarmx_missions WHERE id = ?",
    [missionPk],
  );
  return row.rows[0]!.state;
}
