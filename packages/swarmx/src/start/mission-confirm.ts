/**
 * The confirmation branch of `swarm_start_mission`.
 *
 * Status precedence is contract: a blank decision reason is `invalid` before any
 * lookup, an unknown hash is `stale_draft`, a hash mismatch is `stale_draft`
 * even when an agent is unresolved, and only a current hash reaches creation.
 */
import { emitDecision } from "../session-events.js";
import { loadDraft } from "../workunit/drafts.js";
import { getMission } from "../workunit/mission.js";
import { missionDraftHash, type MissionDraft } from "./create.js";
import {
  TOOL,
  createFromDraft,
  createdFromExisting,
  emptyOutput,
  guardMissionStart,
  loadRoster,
  resolveAgents,
  workerPermissionViolations,
  type MissionToolDeps,
  type StartMissionInput,
  type StartMissionOutput,
} from "./mission-create.js";
import {
  asRecord,
  cellTableRows,
  invalid,
  renderCellTable,
  renderCellWaves,
} from "./mission-cells.js";
import type { Violation } from "./types.js";

function blankReason(decisions: StartMissionInput["decisions"]): Violation | null {
  if (decisions === undefined) return null;
  const record = asRecord(decisions);
  if (record === null) return invalid("decisions must be an object keyed by cell key");
  for (const [key, value] of Object.entries(record)) {
    const decision = asRecord(value);
    if (decision === null || typeof decision["agent"] !== "string" || decision["agent"].trim().length === 0) {
      return invalid(`decision for "${key}" needs a non-empty agent`, [key]);
    }
    if (typeof decision["reason"] !== "string" || decision["reason"].trim().length === 0) {
      return invalid(`decision for "${key}" needs a non-blank reason`, [key]);
    }
  }
  return null;
}

/**
 * Completes the draft identified by `input.confirm`, or returns `null` when the
 * call is not a confirmation (empty `confirm`) so the caller drafts afresh.
 */
export async function confirmDraft(deps: MissionToolDeps, input: StartMissionInput): Promise<StartMissionOutput | null> {
  const confirm = typeof input.confirm === "string" ? input.confirm.trim() : "";
  if (confirm.length === 0) return null;

  const decisionViolation = blankReason(input.decisions);
  if (decisionViolation !== null) {
    return { ...emptyOutput("invalid", decisionViolation.message), violations: [decisionViolation] };
  }

  const row = await loadDraft(deps.db, deps.project, deps.sessionId);
  const mission = await getMission(deps.db, deps.project, deps.sessionId);
  if (row === null) {
    if (mission !== null && mission.mission_id === `swarmx-${confirm}`) {
      const output = await createdFromExisting(deps.db, mission, confirm, deps.referenceMode);
      emitDecision(deps.runtime.sessionEvents, {
        sessionID: deps.sessionId,
        epicID: mission.epic_id ?? "",
        decisionType: "mission_confirmed",
        payload: {
          project: deps.project,
          mission_id: mission.mission_id,
          mission_pk: mission.id,
          epic_id: mission.epic_id ?? "",
          hash: confirm,
          existing: true,
        },
      });
      return output;
    }
    return {
      ...emptyOutput("stale_draft", "the draft this hash belongs to no longer exists; start again without confirm"),
      next_actions: [{ tool: TOOL, why: "Re-run without confirm to draft the mission again." }],
    };
  }
  if (row.hash !== confirm) {
    return {
      ...emptyOutput("stale_draft", `hash ${confirm} does not match the current draft (${row.hash}); the draft was overwritten`),
      next_actions: [{ tool: TOOL, why: "Re-run without confirm to draft the current plan." }],
    };
  }

  const draft = row.draft as MissionDraft;
  const decisions = input.decisions as Record<string, { agent: string; reason: string }> | undefined;
  const roster = await loadRoster(deps.runtime);
  const { agents, unresolved } = resolveAgents(draft.cells, roster, decisions);
  if (unresolved.length > 0) {
    const cellView = cellTableRows(draft.cells, agents);
    return {
      ...emptyOutput(
        "needs_decisions",
        [
          `cannot resolve an agent for ${unresolved.join(", ")}; pass decisions with a reason per cell`,
          "",
          renderCellTable(cellView),
          "",
          renderCellWaves(cellView),
          "",
          "Décisions attendues : decisions: { <cell>: { agent, reason } } pour chaque cellule « à décider ».",
        ].join("\n"),
      ),
      hash: row.hash,
      cells: cellView,
      next_actions: [
        {
          tool: TOOL,
          args: { confirm: row.hash },
          why: "Confirm with decisions: { <cell>: { agent, reason } } for each unresolved cell.",
        },
      ],
    };
  }
  const permissionViolations = workerPermissionViolations(agents, roster);
  if (permissionViolations.length > 0) {
    const cellView = cellTableRows(draft.cells, agents);
    return {
      ...emptyOutput(
        "invalid",
        [
          "invalid: a resolved worker agent cannot call the required swarm tools",
          "",
          renderCellTable(cellView),
          "",
          ...permissionViolations.map((violation) => `- ${violation.message}`),
        ].join("\n"),
      ),
      hash: row.hash,
      violations: permissionViolations,
      cells: cellView,
    };
  }
  const incomingMissionId = `swarmx-${missionDraftHash(draft)}`;
  await guardMissionStart({
    runtime: deps.runtime,
    db: deps.db,
    project: deps.project,
    sessionId: deps.sessionId,
    incomingMissionId,
  });
  const created = await createFromDraft(
    deps.runtime,
    deps.projectPath,
    deps.project,
    deps.sessionId,
    draft,
    agents,
    deps.db,
    deps.referenceMode,
    [],
  );
  if (created.status === "created" && created.mission !== undefined) {
    emitDecision(deps.runtime.sessionEvents, {
      sessionID: deps.sessionId,
      epicID: created.mission.epic_id,
      decisionType: "mission_confirmed",
      payload: {
        project: deps.project,
        mission_id: created.mission.mission_id,
        epic_id: created.mission.epic_id,
        hash: row.hash,
        cells: draft.cells.length,
        mode: draft.mode,
      },
    });
  }
  return created;
}
