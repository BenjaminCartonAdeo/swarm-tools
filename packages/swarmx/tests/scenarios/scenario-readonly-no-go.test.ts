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
import { expect, test } from "bun:test";
import { listUnits } from "../../src/workunit/mission";
import { saveDraft } from "../../src/workunit/drafts";
import { cellPrompt, createScenario, scenarioInternals, scenarioOutput } from "./driver";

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

test("read-only NO-GO mission: unverifiable review, feedback to retry, abandon, start guard", async () => {
  const scenario = await createScenario({
    cliScript: {
      swarm_spawn_retry: { stdout: { prompt: RETRY_BACKEND_BODY } },
    },
  });
  // A second plan is drafted before mission A exists: a draft *started* while A
  // is OPEN is refused by the pre-existing draft guard. Creating A deletes the
  // pending draft, so it is captured and restored below to reach the
  // confirm-time guard (Task 5) rather than the draft-time one.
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
  expect(typeof draft.hash).toBe("string");
  const internals = scenarioInternals(scenario);
  const pendingDrafts = await internals.db.query<{
    project: string;
    session_id: string;
    hash: string;
    draft_json: string;
    created_at: number;
  }>("SELECT project, session_id, hash, draft_json, created_at FROM swarmx_mission_drafts");
  const pendingDraft = pendingDrafts.rows[0];
  if (pendingDraft === undefined) throw new Error("the tool persisted no mission draft");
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
  expect(created.status).toBe("created");
  expect(created.cells).toHaveLength(5);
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
  expect(submitted.status).toBe("pending_review");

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

  // 1. An unverifiable review resolves to needs_changes and the unit is
  //    CHANGES_REQUESTED — never DONE.
  expect(feedback.verdict).toBe("needs_changes");
  expect(feedback.unit_state).toBe("CHANGES_REQUESTED");
  expect(feedback.unit_state).not.toBe("DONE");
  const missionPk = await internals.missionPk();
  const requisitioned = (await listUnits(internals.db, missionPk)).find(
    (unit) => unit.cell_id === audited.cell_id,
  )!;
  expect(requisitioned.state).toBe("CHANGES_REQUESTED");
  expect(requisitioned.review_verdict).toBe("needs_changes");

  // 2. swarm_status exposes all twelve issues on the per-cell view.
  const status = scenarioOutput<{
    agents: Array<{
      bead_id: string;
      derived_status: string;
      files: string[];
      review_feedback: { verdict: string; issues: unknown[] } | null;
    }>;
  }>(await scenario.call("swarm_status", { epic_id: epic }));
  const view = status.agents.find((agent) => agent.bead_id === audited.cell_id)!;
  expect(view.derived_status).toBe("needs_changes");
  expect(view.review_feedback).not.toBeNull();
  expect(view.review_feedback?.verdict).toBe("needs_changes");
  expect(view.review_feedback?.issues).toHaveLength(12);
  expect(view.review_feedback?.issues).toEqual(ISSUES);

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

  // 6 (call recorded here, asserted below): a second mission for a different
  //    epic is refused while the first one is still OPEN. The call must happen
  //    before swarm_finish, but its assertion stays in scenario order.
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

  // 6. The second start was refused while the first mission was OPEN.
  expect(stateBeforeSecondStart).toBe("OPEN");
  expect(refused.status).toBe("invalid");
  expect(refused.summary).toMatch(/OPEN mission/);
  expect(refused.summary).toContain("finish");
  expect(refused.next_actions.some((action) => action.tool === "swarm_finish")).toBe(true);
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
