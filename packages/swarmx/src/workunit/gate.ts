/**
 * Ordered dispatch gate (extracted from `dispatch.ts`).
 *
 * The gate is deliberately strict and its refusal precedence is part of the
 * contract. `loadGateContext` performs only the steps that must happen before
 * context exists (skip, caller, prompt string, marker) plus refusal-free reads;
 * `assertGate` then evaluates one predicate per step, in the original order.
 */
import { createHash, randomUUID } from "node:crypto";

import type { LegacyMissionStateStore } from "../state";
import {
  DispatchGateError,
  type CellMarker,
  type DispatchAgentInfo,
  dispatchAgentList,
} from "../types";
import type { DispatchBeforeEvent } from "../dispatch";
import type { WorkUnitRuntime } from "./ports";
import { getMission, listUnits } from "./mission";
import { CLEANUP_LOCK_STALE_MS, cleanupLockName, isWorkUnitLockActive } from "./locks";
import { loadCellSpec, listCellSpecs, type CellSpecRow } from "./specs";
import { derivedCellStatus } from "./derived-status";
import { cellMarker, normalizePrompt } from "../start/prompt";
import { asRecord } from "../start/mission-cells";
import { agentMissingWorkerTools, agentProtocolMode, canonicalAgentID } from "../roster";

/** Name of the V2 tool that dispatches a subtask to an agent. */
export const DISPATCH_TOOL_NAME = "subagent";

/**
 * Strict marker form. Exactly one space after `<!--` and before `-->`, exactly
 * one `; ` separator. Anything else is malformed, never guessed.
 */
const CELL_MARKER_PATTERN = /<!-- swarmx:cell=([^\s;<>]+); epic=([^\s;<>]+) -->/g;
const DISPATCH_TOKEN_PATTERN = /<!-- swarmx:dispatch=([a-f0-9-]+) -->/gi;
const FOLLOWUP_MARKER_PATTERN = /<!--\s*swarmx:followup(?:=read-only)?\s*-->/i;
const FOLLOWUP_LIVE_STATES = new Set(["RESERVED", "BOUND", "IN_REVIEW", "CHANGES_REQUESTED"]);

/** Detects an attempted marker so malformed markers are not reported as absent. */
const MARKER_NEAR_MISS = /<!--\s*swarmx/i;

type UnitRow = Awaited<ReturnType<typeof listUnits>>[number];
type NativeMission = NonNullable<Awaited<ReturnType<typeof getMission>>>;

/** Mission-state fields the gate reads. */
interface MissionStateLike {
  readonly active: boolean;
  readonly missionID?: string;
}

/** Everything a predicate needs, loaded (not yet validated) by {@link loadGateContext}. */
export interface GateContext {
  readonly legacyStore: LegacyMissionStateStore;
  readonly workUnit: WorkUnitRuntime;
  readonly event: DispatchBeforeEvent;
  readonly dispatchToken: string;
  readonly projectID: string;
  readonly missionState: MissionStateLike;
  readonly marker: CellMarker;
  readonly targetAgent: unknown;
  /** Resolved by `assertAgentTarget`; undefined until then. */
  agent: DispatchAgentInfo | undefined;
  readonly nativeMission: NativeMission | null;
  readonly specRow: CellSpecRow | null;
  readonly units: readonly UnitRow[];
  readonly priorCall: UnitRow | undefined;
  readonly countIteration: boolean;
  readonly attemptNo: number;
  readonly budgetCharge: number;
  readonly followUp: boolean;
}

function promptCandidates(input: unknown): string[] {
  const record = asRecord(input);
  if (record === null) return [];
  const candidates: string[] = [];
  if (typeof record.prompt === "string" && record.prompt.length > 0) candidates.push(record.prompt);
  if (typeof record.description === "string" && record.description.length > 0) {
    candidates.push(record.description);
  }
  return candidates;
}

/**
 * Extracts the unique cell marker from the dispatch input.
 *
 * @throws DispatchGateError `cell_marker_missing` when absent,
 * `cell_marker_malformed` when a near-miss or a duplicate is found.
 */
export function extractCellMarker(input: unknown): CellMarker {
  const candidates = promptCandidates(input);
  if (candidates.length === 0) {
    throw new DispatchGateError(
      "cell_marker_missing",
      undefined,
      "dispatch input has no prompt or description string",
    );
  }
  const matches = candidates.flatMap((text) => [...text.matchAll(CELL_MARKER_PATTERN)]);
  if (matches.length === 0) {
    const attempted = candidates.some((text) => MARKER_NEAR_MISS.test(text));
    throw new DispatchGateError(
      attempted ? "cell_marker_malformed" : "cell_marker_missing",
      undefined,
      "expected exactly one <!-- swarmx:cell=<id>; epic=<id> -->",
    );
  }
  if (matches.length > 1) {
    throw new DispatchGateError(
      "cell_marker_malformed",
      undefined,
      `${matches.length} markers found; expected exactly 1`,
    );
  }
  const marker = matches[0];
  const dispatchTokens = candidates.flatMap((text) => [...text.matchAll(DISPATCH_TOKEN_PATTERN)]);
  if (dispatchTokens.length > 1) {
    throw new DispatchGateError(
      "cell_marker_malformed",
      marker[1],
      `${dispatchTokens.length} dispatch tokens found; expected exactly 1`,
    );
  }
  const dispatchToken = dispatchTokens[0]?.[1];
  return {
    cellID: marker[1],
    epicID: marker[2],
    ...(dispatchToken === undefined ? {} : { dispatchToken }),
  };
}

async function requireCoordinatorCaller(store: LegacyMissionStateStore, callerID: string): Promise<void> {
  const caller = dispatchAgentList(await store.listAgents()).find((agent) => agent.id === callerID);
  const coordinatorIDs = new Set(["swarm/swarm-coordinator", "build", "plan"]);
  if (
    caller === undefined ||
    !coordinatorIDs.has(caller.id) ||
    caller.mode !== "primary" ||
    caller.hidden
  ) {
    throw new DispatchGateError(
      "caller_not_coordinator",
      undefined,
      `agent "${callerID}" cannot dispatch; only a coordinator primary may do so`,
    );
  }
}

async function requireDispatchableAgent(
  store: LegacyMissionStateStore,
  agentID: string,
): Promise<DispatchAgentInfo> {
  const roster = dispatchAgentList(await store.listAgents());
  const canonicalID = canonicalAgentID(roster, agentID);
  const found =
    canonicalID === undefined ? undefined : roster.find((agent) => agent.id === canonicalID);
  if (found === undefined) {
    throw new DispatchGateError(
      "agent_unknown",
      undefined,
      `agent "${agentID}" is not in the roster; no fallback agent is applied`,
      {
        next_actions: [
          { tool: "swarm_roster", why: "List dispatchable agent ids and their capabilities." },
        ],
      },
    );
  }
  if (found.hidden || found.mode === "primary") {
    throw new DispatchGateError(
      "agent_not_dispatchable",
      undefined,
      `agent "${found.id}" is ${found.hidden ? "hidden" : "primary"}`,
    );
  }
  return found;
}

/** A one-use capability appended by the gate; stripped before comparing prompts. */
const DISPATCH_TOKEN_TAIL = /\n\n<!-- swarmx:dispatch=[a-f0-9-]+ -->$/i;

function stripDispatchToken(prompt: string): string {
  return normalizePrompt(prompt.replace(DISPATCH_TOKEN_TAIL, ""));
}

/** First index where `got` differs from `expected` (the shorter length on a prefix). */
function firstDivergence(expected: string, got: string): number {
  const limit = Math.min(expected.length, got.length);
  let index = 0;
  while (index < limit && expected[index] === got[index]) index += 1;
  return index;
}

function bareMarker(input: unknown, marker: CellMarker): boolean {
  const record = asRecord(input);
  if (record === null || typeof record.prompt !== "string") return false;
  return normalizePrompt(record.prompt) === normalizePrompt(cellMarker(marker.cellID, marker.epicID));
}

function attachDispatchToken(input: unknown, dispatchToken: string, cellID: string): void {
  const record = asRecord(input);
  if (record === null || typeof record.prompt !== "string") {
    throw new DispatchGateError(
      "dispatch_token_missing",
      cellID,
      "the active mission requires a prompt string so the one-use capability can be attached",
    );
  }
  const prompt = record.prompt;
  const matches = [...prompt.matchAll(DISPATCH_TOKEN_PATTERN)];
  if (matches.length > 1 || (matches.length === 1 && matches[0]?.[1] !== dispatchToken)) {
    throw new DispatchGateError("dispatch_token_reused", cellID, "prompt capability does not match the reserved dispatch");
  }
  if (matches.length === 0) {
    record.prompt = `${prompt}\n\n<!-- swarmx:dispatch=${dispatchToken} -->`;
  }
}

/**
 * Enforces prompt integrity against the frozen rendered prompt (Task 22).
 *
 * Accepted forms: the stored prompt (CRLF and trailing whitespace normalized),
 * or the stored prompt followed by a `## Coordinator addendum` section. The
 * prompt may also be the cell marker alone; it is replaced with the stored
 * rendered prompt before the dispatch token is attached. The marker is
 * unambiguous (it carries the cell id) and injecting the frozen prompt is
 * strictly safer than rejecting it, so this is always allowed when a spec row
 * exists — not just when `SWARMX_PROMPT_REFERENCE` is set.
 */
const PROMPT_MISMATCH_RUNBOOK = "swarmx-runbooks/references/prompt-mismatch.md";

function enforcePromptIntegrity(input: unknown, marker: CellMarker, spec: CellSpecRow): void {
  const record = asRecord(input);
  if (record === null || typeof record.prompt !== "string") return;
  const raw = record.prompt;
  const expected = normalizePrompt(spec.renderedPrompt);

  if (bareMarker(input, marker)) {
    record.prompt = spec.renderedPrompt;
    return;
  }

  const normalized = stripDispatchToken(raw);
  const rest = normalized.slice(expected.length);
  const addendumAccepted =
    normalized.startsWith(`${expected}\n`) &&
    rest.replace(/^\n+/, "").startsWith("## Coordinator addendum");
  if (normalized === expected || addendumAccepted) return;

  const offset = firstDivergence(expected, normalized);
  throw new DispatchGateError(
    "prompt_mismatch",
    marker.cellID,
    `prompt does not match the frozen cell spec (first divergence at byte ${offset}; expected ${expected.length} bytes, got ${normalized.length}). Recovery: resend the bare cell marker alone so the gate injects the stored prompt, or copy the stored prompt verbatim from swarmx_cell_specs. Runbook: ${PROMPT_MISMATCH_RUNBOOK}`,
    {
      divergence_offset: offset,
      expected_length: expected.length,
      got_length: normalized.length,
      recovery: "bare_marker",
      runbook: PROMPT_MISMATCH_RUNBOOK,
      next_actions: [
        {
          tool: "subagent",
          why: "Resend the bare cell marker alone; the gate injects the stored rendered prompt.",
        },
        {
          tool: "swarm_subtask_prompt",
          args: { bead_id: marker.cellID },
          why: "Copy the frozen rendered prompt verbatim from swarmx_cell_specs.",
        },
      ],
    },
  );
}

function followUpSessionIDOf(inputRecord: Record<string, unknown> | null): string | undefined {
  const value = inputRecord?.sessionID;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function assertFollowUpBound(sessionID: string, units: readonly UnitRow[], marker: CellMarker): void {
  const bound = units.find(
    (unit) =>
      unit.worker_session === sessionID &&
      unit.cell_id === marker.cellID &&
      FOLLOWUP_LIVE_STATES.has(unit.state),
  );
  if (bound !== undefined) return;
  throw new DispatchGateError(
    "followup_session_mismatch",
    marker.cellID,
    `session ${sessionID} is not bound to a live worker of this cell; dispatch a new worker or check swarm_status`,
    {
      next_actions: [
        { tool: "swarm_mission_status", why: "Check the live worker session bound to this cell." },
        { tool: "subagent", why: "Dispatch a new worker without a sessionID." },
      ],
    },
  );
}

function iterationCharged(
  inputRecord: Record<string, unknown> | null,
  prompt: string,
  followUp: boolean,
): boolean {
  if (followUp) return false;
  return !(
    inputRecord?.purpose === "followup" ||
    inputRecord?.read_only === true ||
    FOLLOWUP_MARKER_PATTERN.test(prompt)
  );
}

/** Aggregates what the predicates need. Performs refusal-free reads only. */
export async function loadGateContext(
  legacyStore: LegacyMissionStateStore,
  workUnit: WorkUnitRuntime,
  event: DispatchBeforeEvent,
): Promise<GateContext | null> {
  if (event.tool !== DISPATCH_TOOL_NAME) return null;
  const projectID = event.projectID ?? legacyStore.projectID;
  if (projectID === undefined) return null;
  const missionState = await workUnit.store.load(projectID, event.sessionID);
  if (missionState === undefined || !missionState.active) return null;
  await requireCoordinatorCaller(legacyStore, event.agent);
  if (typeof asRecord(event.input)?.prompt !== "string") {
    throw new DispatchGateError(
      "dispatch_token_missing",
      undefined,
      "native subagent input must include a prompt string",
    );
  }
  const marker = extractCellMarker(event.input);
  const targetAgent = asRecord(event.input)?.agent;
  const nativeMission = await getMission(workUnit.db, projectID, event.sessionID);
  const specRow = await loadCellSpec(workUnit.db, marker.cellID);
  // A cell id is only meaningful inside its own mission. Dispatching a cell
  // from a superseded mission would compare against the wrong frozen prompt and
  // bind a unit to the live mission with a cell it never declared.
  if (specRow !== null && nativeMission !== null && specRow.missionPk !== nativeMission.id) {
    throw new DispatchGateError(
      "cell_mission_mismatch",
      marker.cellID,
      "this cell belongs to another mission (likely a cancelled or replaced one); read the live cell ids from swarm_mission_status and dispatch those",
    );
  }
  const units = await listUnits(workUnit.db, nativeMission?.id ?? "");
  const priorCall = units.find((unit) => unit.call_id === event.id);
  const inputRecord = asRecord(event.input);
  const prompt = typeof inputRecord?.prompt === "string" ? inputRecord.prompt : "";
  const followUpSessionID = followUpSessionIDOf(inputRecord);
  const followUp = followUpSessionID !== undefined;
  if (followUpSessionID !== undefined) assertFollowUpBound(followUpSessionID, units, marker);
  const countIteration = iterationCharged(inputRecord, prompt, followUp);
  const dispatchToken = priorCall?.dispatch_token ?? marker.dispatchToken ?? randomUUID();
  const attemptNo = priorCall?.attempt_no ?? (
    Math.max(0, ...units.filter((unit) => unit.cell_id === marker.cellID).map((unit) => unit.attempt_no)) + 1
  );
  const budgetCharge = countIteration ? 1 : 0;
  return {
    legacyStore,
    workUnit,
    event,
    dispatchToken,
    projectID,
    missionState,
    marker,
    targetAgent,
    agent: undefined,
    nativeMission,
    specRow,
    units,
    priorCall,
    countIteration,
    attemptNo,
    budgetCharge,
    followUp,
  };
}

async function assertCleanupIdle(context: GateContext): Promise<void> {
  const { workUnit, projectID, marker } = context;
  if (await isWorkUnitLockActive(workUnit.db, {
    name: cleanupLockName(projectID),
    now: Date.now(),
    staleAfterMs: CLEANUP_LOCK_STALE_MS,
  })) {
    throw new DispatchGateError(
      "cleanup_in_progress",
      marker.cellID,
      "retry after the worktree cleanup finishes",
    );
  }
}

async function assertAgentTarget(context: GateContext): Promise<DispatchAgentInfo> {
  const targetAgentID = context.targetAgent;
  const { marker } = context;
  if (typeof targetAgentID !== "string" || targetAgentID.trim().length === 0) {
    throw new DispatchGateError(
      "agent_missing",
      marker.cellID,
      "subagent input must include a non-empty target agent ID",
    );
  }
  if (targetAgentID !== targetAgentID.trim()) {
    throw new DispatchGateError(
      "agent_unknown",
      marker.cellID,
      "subagent input must use the exact V2 agent ID from the roster",
    );
  }
  const agent = await requireDispatchableAgent(context.legacyStore, targetAgentID);
  context.agent = agent;
  return agent;
}

async function assertMissionGeneration(context: GateContext): Promise<NativeMission> {
  const { missionState, nativeMission, marker } = context;
  if (missionState.missionID === undefined) {
    throw new DispatchGateError("mission_changed", marker.cellID, "native mission has no generation ID");
  }
  if (nativeMission === null || nativeMission.mission_id !== missionState.missionID) {
    throw new DispatchGateError("mission_changed", marker.cellID, "native mission changed while dispatch was validated");
  }
  return nativeMission;
}

async function assertAssignment(context: GateContext, nativeMission: NativeMission): Promise<void> {
  const { workUnit, event, projectID, marker } = context;
  const assignment = await workUnit.db.query(
    `SELECT cell_id FROM swarmx_legacy_assignments
     WHERE project = ? AND cell_id = ? AND mission_pk = ? AND owner = ? AND state = 'assigned' LIMIT 1`,
    [projectID, marker.cellID, nativeMission.id, event.sessionID],
  );
  if (assignment.rows.length === 0) {
    throw new DispatchGateError(
      "cell_not_assigned",
      marker.cellID,
      "no assignment recorded; run swarm_set_agent before dispatching",
    );
  }
}

async function assertPromptIntegrity(context: GateContext): Promise<void> {
  const { event, marker, specRow } = context;
  if (context.followUp) return;
  if (specRow === null) {
    // No frozen spec means no worker prompt and no unit: reserving here would
    // leave a phantom attempt that only ever gets CANCELLED at close.
    throw new DispatchGateError(
      "no_frozen_prompt",
      marker.cellID,
      "no frozen cell spec exists for this cell (swarmx_cell_specs), so no work unit was created. Recovery: create the mission specs with swarm_start_mission, or read the live cell ids from swarm_mission_status.",
      {
        reason_code: "no_frozen_prompt",
        next_actions: [
          { tool: "swarm_mission_status", why: "Read the live cell ids and their frozen specs." },
          { tool: "swarm_start_mission", why: "Create the mission specs before dispatching." },
        ],
      },
    );
  }
  enforcePromptIntegrity(event.input, marker, specRow);
}

/**
 * Enforces that the frozen spec's protocol mode still matches the agent.
 *
 * The prompt was rendered once at creation from `protocol_mode`, so a later
 * `swarm_set_agent` must not bind a native prompt to an agent denied its
 * required tools (it could never call `swarm_complete`), nor dispatch a cell
 * whose spec was refused.
 */
interface SpecAgentResolution {
  readonly canonicalID: string | undefined;
  readonly entry: DispatchAgentInfo | undefined;
}

async function parseSpecAgent(context: GateContext, agent: DispatchAgentInfo): Promise<SpecAgentResolution> {
  const roster = dispatchAgentList(await context.legacyStore.listAgents());
  const canonicalID = canonicalAgentID(roster, agent.id);
  const entry =
    canonicalID === undefined ? undefined : roster.find((candidate) => candidate.id === canonicalID);
  return { canonicalID, entry };
}

function assertAgentMatchesSpec(
  marker: CellMarker,
  specRow: CellSpecRow,
  agentID: string,
  resolved: SpecAgentResolution,
): DispatchAgentInfo {
  if (resolved.entry === undefined) {
    throw new DispatchGateError(
      "protocol_mismatch",
      marker.cellID,
      `agent ${agentID} is not present in the canonical roster; re-resolve the agent with swarm_roster`,
      { protocol_mode: specRow.protocolMode, agent: agentID },
    );
  }
  if (specRow.agentCanonique !== null && resolved.canonicalID !== specRow.agentCanonique) {
    throw new DispatchGateError(
      "protocol_mismatch",
      marker.cellID,
      `the frozen cell spec is bound to agent ${specRow.agentCanonique} but the dispatch targets ${resolved.canonicalID}; re-assign the cell with swarm_set_agent`,
      {
        protocol_mode: specRow.protocolMode,
        agent: resolved.canonicalID,
        expected_agent: specRow.agentCanonique,
        next_actions: [
          { tool: "swarm_roster", why: "List the canonical agent ids." },
          { tool: "swarm_set_agent", why: "Re-assign and refreeze the cell with the canonical agent." },
        ],
      },
    );
  }
  return resolved.entry;
}

function assertProtocolModeMatches(marker: CellMarker, specRow: CellSpecRow, entry: DispatchAgentInfo): void {
  const actualMode = agentProtocolMode(entry);
  if (actualMode === "refused") {
    throw new DispatchGateError(
      "protocol_mismatch",
      marker.cellID,
      `agent ${entry.id} is hidden or primary and cannot run a frozen worker prompt`,
      { protocol_mode: specRow.protocolMode, agent: entry.id },
    );
  }
  if (specRow.protocolMode === "broker" && actualMode === "native") {
    throw new DispatchGateError(
      "protocol_mismatch",
      marker.cellID,
      `the frozen prompt is broker but agent ${entry.id} has native swarm tools; re-create the cell spec or assign a broker agent`,
      {
        protocol_mode: specRow.protocolMode,
        agent: entry.id,
        next_actions: [
          { tool: "swarm_roster", why: "List agents and their capabilities." },
          { tool: "swarm_set_agent", why: "Assign an agent matching the frozen protocol mode." },
        ],
      },
    );
  }
}

function assertNativeTools(marker: CellMarker, specRow: CellSpecRow, entry: DispatchAgentInfo): void {
  if (specRow.protocolMode !== "native") return;
  const missing = agentMissingWorkerTools(entry);
  if (missing.length === 0) return;
  throw new DispatchGateError(
    "protocol_mismatch",
    marker.cellID,
    `the frozen prompt is native but agent ${entry.id} is denied ${missing.join(", ")}; assign a broker-capable agent with swarm_set_agent or re-create the cell spec`,
    {
      protocol_mode: specRow.protocolMode,
      agent: entry.id,
      missing_tools: missing,
      next_actions: [
        { tool: "swarm_roster", why: "List agents and their capabilities." },
        { tool: "swarm_set_agent", why: "Assign a broker-capable agent to the cell." },
      ],
    },
  );
}

async function assertProtocolConsistent(context: GateContext): Promise<void> {
  const { marker, specRow, agent } = context;
  if (specRow === null || agent === undefined) return;
  if (specRow.protocolMode === "refused") {
    throw new DispatchGateError(
      "protocol_mismatch",
      marker.cellID,
      "the frozen cell spec refuses every agent (hidden, primary or unresolvable); re-create the mission with a dispatchable agent",
      { protocol_mode: specRow.protocolMode },
    );
  }
  const resolved = await parseSpecAgent(context, agent);
  const entry = assertAgentMatchesSpec(marker, specRow, agent.id, resolved);
  assertProtocolModeMatches(marker, specRow, entry);
  assertNativeTools(marker, specRow, entry);
}

/**
 * Refuses a dispatch whose declared dependency has not completed (Task 23).
 *
 * A dependency is satisfied by a `DONE` unit for the dependency cell, or by a
 * recorded waiver. Anything else — including a dependency that never started —
 * blocks the dispatch with `dependency_not_done`.
 */
async function assertDependenciesDone(context: GateContext, missionPk: string): Promise<void> {
  const { workUnit, marker, specRow: spec } = context;
  if (spec === null || spec.spec.depends_on.length === 0) return;
  const waived = new Set(spec.waived.map((entry) => entry.dependencyId));
  const specs = await listCellSpecs(workUnit.db, missionPk);
  const byKey = new Map(specs.map((row) => [row.specKey, row]));
  const units = await listUnits(workUnit.db, missionPk);
  for (const dependencyKey of spec.spec.depends_on) {
    if (waived.has(dependencyKey)) continue;
    const dependency = byKey.get(dependencyKey);
    const latest = dependency === undefined
      ? undefined
      : units
        .filter((unit) => unit.cell_id === dependency.cellId)
        .sort((left, right) => right.attempt_no - left.attempt_no)[0];
    if (latest?.state === "DONE") continue;
    const dependencyStatus = derivedCellStatus({ hiveStatus: null, unit: latest ?? null, blockedBy: [] });
    throw new DispatchGateError(
      "dependency_not_done",
      marker.cellID,
      `dependency ${dependencyKey} is ${dependencyStatus}`,
      { dependency_id: dependencyKey, dependency_status: dependencyStatus },
    );
  }
}

function assertToken(context: GateContext): void {
  const { marker, priorCall } = context;
  if (context.followUp) return;
  if (marker.dispatchToken !== undefined && priorCall === undefined) {
    throw new DispatchGateError("dispatch_token_reused", marker.cellID, "a dispatch capability cannot be supplied in a new tool call");
  }
}

async function reserveOrReplay(
  context: GateContext & { agent: DispatchAgentInfo },
  missionID: string,
): Promise<void> {
  if (context.followUp) return;
  const {
    workUnit, event, dispatchToken, projectID, marker,
    units, priorCall, attemptNo, budgetCharge, agent,
  } = context;
  const coordinator = { kind: "coordinator" as const, sessionId: event.sessionID };
  const retryIdemKey = (attempt: number): string => createHash("sha256")
    .update(`${projectID}|${missionID}|${marker.cellID}|${attempt}`)
    .digest("hex");
  if (priorCall !== undefined && priorCall.retry_of !== null) {
    // Replay of a retry dispatch: reuse only when every identity field still matches.
    const prior = units.find((unit) => unit.id === priorCall.retry_of);
    if (
      marker.dispatchToken !== priorCall.dispatch_token ||
      priorCall.cell_id !== marker.cellID ||
      priorCall.worker_agent !== agent.id ||
      prior === undefined ||
      prior.state !== "CHANGES_REQUESTED" ||
      prior.cell_id !== marker.cellID ||
      priorCall.attempt_no !== prior.attempt_no + 1 ||
      priorCall.idem_key !== retryIdemKey(priorCall.attempt_no)
    ) {
      throw new DispatchGateError("dispatch_token_reused", marker.cellID, "retry dispatch replay does not match the reserved retry unit");
    }
    attachDispatchToken(event.input, priorCall.dispatch_token ?? dispatchToken, marker.cellID);
    return;
  }
  if (priorCall === undefined) {
    const cellUnits = units.filter((unit) => unit.cell_id === marker.cellID);
    const latest = cellUnits.reduce<(typeof cellUnits)[number] | undefined>(
      (best, unit) => (best === undefined || unit.attempt_no > best.attempt_no ? unit : best),
      undefined,
    );
    if (latest?.state === "CHANGES_REQUESTED") {
      // The native dispatch gate is the sole creator of retry units.
      const retried = await workUnit.commands.retry(coordinator, {
        priorUnitId: latest.id,
        workerAgent: agent.id,
        callId: event.id,
        dispatchToken,
        budgetCharge,
      });
      attachDispatchToken(event.input, retried.dispatch_token ?? dispatchToken, marker.cellID);
      return;
    }
  }
  const unit = await workUnit.commands.reserve(
    coordinator,
    {
      project: projectID,
      missionId: missionID,
      workerAgent: agent.id,
      callId: event.id,
      dispatchToken,
      cellId: marker.cellID,
      budgetCharge: priorCall?.budget_charge ?? budgetCharge,
      idemKey: priorCall?.idem_key ?? `dispatch:${projectID}:${event.sessionID}:${event.id}`,
      attemptNo,
    },
  );
  attachDispatchToken(event.input, unit.dispatch_token ?? dispatchToken, marker.cellID);
}

/**
 * Evaluates the ordered gate. Refusal precedence is the contract: each
 * predicate owns exactly one original step and they run in the original order.
 */
export async function assertGate(context: GateContext): Promise<void> {
  await assertCleanupIdle(context);
  const agent = await assertAgentTarget(context);
  const nativeMission = await assertMissionGeneration(context);
  await assertAssignment(context, nativeMission);
  await assertPromptIntegrity(context);
  await assertProtocolConsistent(context);
  await assertDependenciesDone(context, nativeMission.id);
  assertToken(context);
  await reserveOrReplay({ ...context, agent }, nativeMission.mission_id);
}
