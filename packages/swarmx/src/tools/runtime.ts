/**
 * Runtime, session and project resolution helpers shared by the swarmx tool
 * catalogue.
 *
 * Dependency rule: may import `./errors` and the domain modules, never
 * `catalog.ts`, so the module graph stays acyclic.
 */
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

import { emitViolation } from "../session-events";
import {
  isPortableRepoRelativePath,
  isWellFormedFileEntry,
  isWithinProject,
  normalizeRepoFilePath,
  resolveMissingFileEntry,
} from "../repo-paths";
import type { WorkspaceIdentity } from "../workspace";
import { assertProjectKeyShape, resolveCanonicalProjectKeyForIdentity, stripTrailingSeparators } from "./project-identity";
import { getMission, listMissions, listUnits } from "../workunit/mission";
import { selectMissionOrphanCandidates } from "../workunit/projection";
import type { Mission, WorkUnit } from "../workunit/schema";
import { reapExpiredLeases, renewWorkerLease } from "../workunit/store/unit";
import { LocalToolError, dispatchAgentList } from "../types";
import type {
  CellMarker,
  MissionState,
  SwarmxRuntime,
  ToolExecuteContextLike,
} from "../types";
import type { RosterAgent } from "../roster";
import { asArguments, isVerificationGateReceipt } from "./errors";
import type { VerificationGateReceipt } from "./errors";

async function loadRosterEntries(
  tool: string,
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
): Promise<readonly RosterAgent[]> {
  // <!-- ponytail: V2 context.agent is the caller ID, not an agent-list API. -->
  const reader = runtime.listAgents;
  if (reader === undefined) {
    throw new LocalToolError(tool, "runtime_unavailable", "no agent roster reader is wired");
  }
  try {
    return dispatchAgentList(await reader());
  } catch (error) {
    throw new LocalToolError(
      tool,
      "runtime_unavailable",
      `cannot read the agent roster: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Resolves the workspace identity of a session and records it in the
 * per-session runtime scope.
 *
 * A session can be moved to another worktree after plugin setup; the resolver
 * re-runs when the session directory changes, so project validation and CLI cwd
 * follow the session instead of the checkout captured at setup. Every seen
 * worktree is registered in `swarmx_workspace_paths` (best effort). Absent or
 * failing wiring leaves the previous scope untouched.
 */
export async function syncWorkspace(
  runtime: SwarmxRuntime,
  sessionID?: string,
): Promise<WorkspaceIdentity | undefined> {
  const resolver = runtime.resolveWorkspace;
  if (resolver === undefined) return undefined;
  let identity: WorkspaceIdentity | undefined;
  try {
    identity = await resolver(sessionID);
  } catch {
    // swarmx: intentional-swallow identity resolution never fails a tool call
    return undefined;
  }
  if (identity === undefined) return undefined;
  const previous = runtime.workspaceScope?.workspace();
  runtime.workspaceScope?.setWorkspace(identity);
  const unchanged =
    previous?.repoIdentity === identity.repoIdentity && previous.repoRoot === identity.repoRoot;
  if (unchanged) return identity;
  if (runtime.recordWorkspacePath !== undefined) {
    try {
      await runtime.recordWorkspacePath(identity);
    } catch {
      // swarmx: intentional-swallow path registration is audit-only
    }
  }
  return identity;
}

/**
 * Renews the lease of the caller's live WorkUnit before a tool runs (plan §3.2).
 *
 * Every tool call from a worker session is activity: without this renewal a
 * worker that legitimately runs longer than the lease TTL would be reaped to
 * `FAILED(lease_expired)` while it is still working. Best effort by design: a
 * runtime without WorkUnit, or a session with no live unit, changes nothing,
 * and a worker that really stopped is still bounded by the reaper.
 */
export async function renewWorkerLeaseForSession(
  runtime: SwarmxRuntime,
  sessionID: string,
): Promise<void> {
  const workUnit = runtime.workUnit;
  if (workUnit === undefined) return;
  try {
    await renewWorkerLease(workUnit.db, { workerSessionId: sessionID });
  } catch {
    // swarmx: intentional-swallow; renewal is best effort and the reaper still bounds a dead worker
  }
}

/** Canonical root of the current call: per-session scope wins over setup. */
function activeProjectPath(runtime: SwarmxRuntime): string | undefined {
  const scoped = runtime.workspaceScope?.projectPath();
  if (scoped !== undefined) return scoped;
  return runtime.projectPath;
}

function resolveProjectID(runtime: SwarmxRuntime): string | undefined {
  const projectID = runtime.projectID;
  return typeof projectID === "string" && projectID.length > 0 ? projectID : undefined;
}

function resolveSessionID(runtime: SwarmxRuntime, context: ToolExecuteContextLike): string | undefined {
  // <!-- ponytail: V2 supplies sessionID directly; keep only the configured fallback. -->
  if (typeof context.sessionID === "string" && context.sessionID.length > 0) return context.sessionID;
  return runtimeSessionID(runtime);
}

/** Session-only fallback for gates that run without a per-call context. */
function runtimeSessionID(runtime: SwarmxRuntime): string | undefined {
  const provider = runtime.sessionID;
  if (typeof provider === "string") return provider.length > 0 ? provider : undefined;
  const provided = provider?.();
  return typeof provided === "string" && provided.length > 0 ? provided : undefined;
}

interface WorkUnitMissionScope {
  readonly mission: Mission;
  readonly projectID: string;
  readonly sessionID: string;
  readonly runtime: NonNullable<SwarmxRuntime["workUnit"]>;
}

async function requireWorkUnitMissionScope(
  tool: string,
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
): Promise<WorkUnitMissionScope> {
  const workUnit = runtime.workUnit;
  const projectID = resolveProjectID(runtime);
  const sessionID = resolveSessionID(runtime, context);
  if (workUnit === undefined || projectID === undefined || sessionID === undefined) {
    throw new LocalToolError(tool, "runtime_unavailable", "WorkUnit mission runtime or session is not wired");
  }
  const mission = await getMission(
    workUnit.db,
    projectID,
    sessionID,
    runtime.workspaceScope?.workspace()?.repoIdentity,
  );
  if (mission === null) {
    throw new LocalToolError(tool, "runtime_unavailable", "native mission is not available for this session");
  }
  // Reaper before every coordinator tool: an overdue lease is a dead worker,
  // never a live unit (plan §3.2, invariant I-6).
  try {
    await reapExpiredLeases(workUnit.db, { missionPk: mission.id });
  } catch {
    // swarmx: intentional-swallow; the tool runs anyway and swarm_reconcile repairs later
  }
  return { runtime: workUnit, mission, projectID, sessionID };
}

const LIVE_UNIT_STATES: ReadonlySet<string> = new Set([
  "RESERVED", "BOUND", "SUBMITTED", "IN_REVIEW", "APPROVED", "PUBLISHING", "RETURNING",
]);
const APPROVED_UNIT_STATES: ReadonlySet<string> = new Set(["APPROVED", "PUBLISHING", "DONE"]);

function isLiveMission(mission: Mission): boolean {
  return mission.state === "OPEN" || mission.state === "CLOSING";
}

/** Read-only project scan: every mission generation with its units. */
async function listProjectNative(
  db: NonNullable<SwarmxRuntime["workUnit"]>["db"],
  projectID: string,
): Promise<{ readonly mission: Mission; readonly units: WorkUnit[] }[]> {
  const missions = await listMissions(db, projectID);
  return Promise.all(missions.map(async (mission) => ({ mission, units: await listUnits(db, mission.id) })));
}

function nativeOrphanCandidates(runtime: SwarmxRuntime, units: WorkUnit[]): WorkUnit[] {
  return selectMissionOrphanCandidates({
    units,
    now: runtime.now?.() ?? Date.now(),
    orphanGraceMs: runtime.orphanGraceMs ?? 0,
  });
}

/** Lifecycle tools are WorkUnit-only: fail typed instead of falling back to raw KV. */
function requireWorkUnitRuntime(tool: string, runtime: SwarmxRuntime): NonNullable<SwarmxRuntime["workUnit"]> {
  if (runtime.workUnit === undefined) {
    throw new LocalToolError(tool, "runtime_unavailable", "WorkUnit runtime is not wired");
  }
  return runtime.workUnit;
}

/**
 * Resolves the active project root to its real path.
 *
 * Review, completion and mission-scope receipts all store this value, so a
 * symlinked or non-canonical wiring cannot leak into persisted state. Returns
 * `undefined` when the host wires no root (or a non-filesystem fixture path);
 * rejected shapes still throw.
 */
async function resolveProjectRoot(tool: string, runtime: SwarmxRuntime): Promise<string | undefined> {
  const declaredPath = activeProjectPath(runtime);
  if (typeof declaredPath !== "string" || declaredPath.trim().length === 0) {
    return undefined;
  }
  const declared = declaredPath.trim();
  assertProjectKeyShape(tool, declared);
  const projectRoot = await realpath(declared).catch(() => undefined); // swarmx: intentional-swallow absence is the expected probe result
  if (projectRoot === undefined) return undefined;
  assertProjectKeyShape(tool, projectRoot);
  return projectRoot;
}

async function canonicalProjectRoot(tool: string, runtime: SwarmxRuntime): Promise<string> {
  const projectRoot = await resolveProjectRoot(tool, runtime);
  if (projectRoot === undefined) {
    throw new LocalToolError(tool, "runtime_unavailable", "active project root is not wired");
  }
  return projectRoot;
}

async function validateProjectRoot(
  runtime: SwarmxRuntime,
  tool: string,
  projectKey: unknown,
): Promise<string> {
  try {
    return await resolveCanonicalProjectKey(runtime, tool, projectKey);
  } catch (error) {
    // Every refusal means the caller tried to scope the mission outside the
    // canonical root: record it before rethrowing. A wiring failure is not a
    // caller attempt, so it stays out of the audit log.
    if (error instanceof LocalToolError && error.code !== "runtime_unavailable") {
      emitViolation(runtime.sessionEvents, {
        sessionID: runtimeSessionID(runtime),
        violationType: "non_canonical_project_key",
        payload: {
          tool,
          code: error.code,
          project_key: typeof projectKey === "string" ? projectKey : null,
        },
      });
    }
    throw error;
  }
}

/**
 * Resolves the caller's `project_key` against the active project.
 *
 * With a workspace identity, `project_key` is optional and non-authoritative:
 * absent derives from the session, and same-repository locations (worktree,
 * subdirectory, bare name, parent checkout) are accepted aliases. Only a
 * different `repoIdentity` is an `identity_conflict`. Without an identity the
 * historical path comparison is kept.
 */
async function resolveCanonicalProjectKey(
  runtime: SwarmxRuntime,
  tool: string,
  projectKey: unknown,
): Promise<string> {
  const identity = runtime.workspaceScope?.workspace();
  if (identity !== undefined) {
    return await resolveCanonicalProjectKeyForIdentity(runtime, identity, tool, projectKey, runtimeSessionID(runtime));
  }
  return resolveCanonicalProjectKeyByPath(runtime, tool, projectKey);
}

async function resolveCanonicalProjectKeyByPath(
  runtime: SwarmxRuntime,
  tool: string,
  projectKey: unknown,
): Promise<string> {
  const projectRoot = await canonicalProjectRoot(tool, runtime);
  if (typeof projectKey !== "string" || projectKey.trim().length === 0) return projectRoot;
  const requested = projectKey.trim();
  // Normalize benign variants (bare project name) to the canonical root instead
  // of rejecting them. Only genuinely different roots (or malformed shapes such
  // as trailing separators / dot segments) still raise non_canonical.
  const shapeIsClean =
    stripTrailingSeparators(requested) === requested &&
    !requested.split(/[\\/]+/).some((segment) => segment === "." || segment === "..");
  // Only normalize truly bare project names (no path separators) to the
  // canonical root. Paths — even ones whose final segment matches — keep going
  // through the strict validation below so malformed shapes are still rejected.
  if (
    shapeIsClean &&
    !/[\\/]/.test(requested) &&
    requested.toLowerCase() === basename(projectRoot).toLowerCase() &&
    !isAbsolute(requested)
  ) {
    return projectRoot;
  }
  assertProjectKeyShape(tool, requested);

  if (isAbsolute(requested)) {
    // Canonical means: no trailing separator and no `.`/`..` segments.
    if (
      stripTrailingSeparators(requested) !== requested ||
      requested.split(/[\\/]+/).some((segment) => segment === "." || segment === "..")
    ) {
      throw new LocalToolError(tool, "invalid_input", "project_key must be the canonical active project root");
    }
  }

  const requestedRoot = await realpath(resolve(projectRoot, requested)).catch(() => undefined); // swarmx: intentional-swallow absence is the expected probe result
  if (requestedRoot === undefined) {
    throw new LocalToolError(tool, "not_found", "project_key must name the active project root");
  }
  // Allow nested git repositories under the workspace root (multi-repo setups).
  // A nested repo is accepted when it contains a .git directory and is under
  // the workspace root.
  if (requestedRoot !== projectRoot) {
    const isNestedRepo =
      requestedRoot.startsWith(projectRoot + sep) &&
      (await stat(resolve(requestedRoot, ".git")).catch(() => undefined)) !== undefined; // swarmx: intentional-swallow absence is the expected probe result
    if (!isNestedRepo) {
      throw new LocalToolError(tool, "conflict", "project_key must name the active project root");
    }
    return requestedRoot;
  }
  return projectRoot;
}

async function resolveFilesTouchedEntry(
  tool: string,
  projectRoot: string,
  entry: unknown,
): Promise<string> {
  if (!isWellFormedFileEntry(entry)) {
    throw new LocalToolError(tool, "invalid_input", "files_touched must contain repo-relative file paths");
  }
  const file = normalizeRepoFilePath(entry);
  const segments = file.split("/");
  if (!isPortableRepoRelativePath(file, segments)) {
    throw new LocalToolError(
      tool,
      "invalid_input",
      "files_touched must contain portable repo-relative file paths without pathspec syntax",
    );
  }

  const targetPath = resolve(projectRoot, ...segments);
  let target: string;
  try {
    target = await realpath(targetPath);
  } catch (error) {
    return resolveMissingFileEntry(tool, projectRoot, targetPath, segments, error);
  }
  if (!isWithinProject(projectRoot, target) || !(await stat(target)).isFile()) {
    throw new LocalToolError(
      tool,
      "invalid_input",
      "files_touched must contain only regular files inside the active project",
    );
  }
  return segments.join("/");
}

async function validateProjectFiles(
  runtime: SwarmxRuntime,
  tool: string,
  input: Record<string, unknown>,
  projectRoot: string,
): Promise<Record<string, unknown>> {
  // Allow empty/absent files_touched for no-file tasks (research, analysis).
  if (!Array.isArray(input.files_touched) || input.files_touched.length === 0) {
    return { ...input, project_key: projectRoot, files_touched: [] };
  }

  const filesTouched: string[] = [];
  for (const entry of input.files_touched) {
    filesTouched.push(await resolveFilesTouchedEntry(tool, projectRoot, entry));
  }

  return { ...input, project_key: projectRoot, files_touched: filesTouched };
}

function runToolForSession(
  runtime: SwarmxRuntime,
  name: string,
  args: Record<string, unknown>,
  sessionID: string,
  timeoutMs?: number,
  cwd?: string,
): Promise<unknown> {
  const projectPath = activeProjectPath(runtime);
  return runtime.runTool(name, args, {
    ...(cwd === undefined && projectPath === undefined ? {} : { cwd: cwd ?? projectPath }),
    env: { OPENCODE_SESSION_ID: sessionID },
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

interface NativeEvidence {
  readonly filesTouched: string[];
  readonly summary: string;
  readonly startTime: number;
  readonly projectPath: string;
  readonly epicID: string;
  readonly workerAgentName: string;
  readonly verification?: VerificationGateReceipt;
}

function nativeEvidence(unit: WorkUnit): NativeEvidence | undefined {
  if (unit.evidence_json === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(unit.evidence_json);
  } catch {
    return undefined;
  }
  const record = asArguments(parsed);
  if (
    !Array.isArray(record.filesTouched) ||
    typeof record.summary !== "string" ||
    typeof record.startTime !== "number" ||
    typeof record.projectPath !== "string" ||
    typeof record.epicID !== "string" ||
    typeof record.workerAgentName !== "string"
  ) {
    return undefined;
  }
  return {
    filesTouched: record.filesTouched.filter((file): file is string => typeof file === "string"),
    summary: record.summary,
    startTime: record.startTime,
    projectPath: record.projectPath,
    epicID: record.epicID,
    workerAgentName: record.workerAgentName,
    ...(isVerificationGateReceipt(record.verification) ? { verification: record.verification } : {}),
  };
}

async function requireOpenNativeMission(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  tool: string,
): Promise<WorkUnitMissionScope> {
  const scope = await requireWorkUnitMissionScope(tool, runtime, context);
  if (scope.mission.state !== "OPEN") {
    throw new LocalToolError(tool, "not_found", "an active swarmx mission is required");
  }
  return scope;
}

/** Latest (highest attempt) unit of a cell in the mission. */
function latestCellUnit(units: readonly WorkUnit[], cellID: string): WorkUnit | undefined {
  return units
    .filter((unit) => unit.cell_id === cellID)
    .sort((left, right) => right.attempt_no - left.attempt_no)[0];
}

async function nativeWorkerUnit(
  runtime: SwarmxRuntime,
  worker: AssignedWorkerScope,
  tool: string,
): Promise<{ readonly unit: WorkUnit; readonly workUnit: NonNullable<SwarmxRuntime["workUnit"]> }> {
  const workUnit = runtime.workUnit;
  const projectID = resolveProjectID(runtime);
  if (workUnit === undefined || projectID === undefined) {
    throw new LocalToolError(tool, "runtime_unavailable", "WorkUnit runtime is not wired");
  }
  const mission = await getMission(workUnit.db, projectID, worker.parentMission.sessionID);
  const unit = mission === null
    ? undefined
    : (await listUnits(workUnit.db, mission.id)).find((candidate) => candidate.call_id === worker.attemptCallID);
  if (unit === undefined) {
    throw new LocalToolError(tool, "conflict", "the worker dispatch has no WorkUnit in its parent mission");
  }
  return { unit, workUnit };
}

async function resolveCallerMode(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  tool: string,
): Promise<RosterAgent["mode"]> {
  if (runtime.listAgents === undefined || context.agent === undefined) {
    throw new LocalToolError(tool, "runtime_unavailable", "cannot verify the calling agent");
  }

  let caller: RosterAgent | undefined;
  try {
    caller = dispatchAgentList(await runtime.listAgents()).find((agent) => agent.id === context.agent);
  } catch {
    throw new LocalToolError(tool, "runtime_unavailable", "cannot verify the calling agent");
  }
  if (caller === undefined) {
    throw new LocalToolError(
      tool,
      "agent_unknown",
      "the calling agent is not present in the V2 roster",
    );
  }
  return caller.mode;
}

interface AssignedWorkerScope {
  readonly marker: CellMarker;
  readonly agent: RosterAgent;
  readonly parentMission: MissionState;
  readonly attemptCallID: string;
}

async function requireAssignedWorkerScope(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  tool: string,
): Promise<AssignedWorkerScope> {
  if (
    context.sessionID === undefined ||
    context.agent === undefined ||
    runtime.resolveWorkerCell === undefined ||
    runtime.resolveWorkerParentSession === undefined
  ) {
    throw new LocalToolError(tool, "runtime_unavailable", "the worker's assigned cell is not available");
  }

  let marker: CellMarker | undefined;
  let parentSessionID: string | null | undefined;
  try {
    [marker, parentSessionID] = await Promise.all([
      runtime.resolveWorkerCell(context.sessionID),
      runtime.resolveWorkerParentSession(context.sessionID),
    ]);
  } catch {
    throw new LocalToolError(tool, "runtime_unavailable", "the worker session context could not be read");
  }
  if (marker === undefined) {
    throw new LocalToolError(
      tool,
      "conflict",
      "the worker prompt must contain exactly one swarmx cell marker",
    );
  }
  if (marker.dispatchToken === undefined) {
    throw new LocalToolError(tool, "conflict", "the worker prompt has no one-use dispatch capability");
  }
  if (parentSessionID === undefined || parentSessionID === null) {
    throw new LocalToolError(tool, "conflict", "the worker session is not bound to this dispatched worker session");
  }

  // The WorkUnit's bound worker_agent is authoritative and is checked by
  // resolveParentMissionForWorker against this caller.
  requireWorkUnitRuntime(tool, runtime);
  const assignment: string | undefined = context.agent;
  if (assignment === undefined) {
    throw new LocalToolError(tool, "conflict", "the dispatched cell has no persisted agent assignment");
  }
  const agent = (await loadRosterEntries(tool, runtime, context)).find(
    (candidate) => candidate.id === assignment || candidate.name === assignment,
  );
  if (agent === undefined || agent.id !== context.agent) {
    throw new LocalToolError(tool, "conflict", "the caller is not the agent assigned to this cell");
  }
  const scope = { marker, agent };
  const dispatch = await resolveParentMissionForWorker(
    runtime,
    scope,
    parentSessionID,
    context.sessionID,
    tool,
  );
  return { ...scope, ...dispatch };
}

async function resolveParentMissionForWorker(
  runtime: SwarmxRuntime,
  worker: Pick<AssignedWorkerScope, "marker" | "agent">,
  parentSessionID: string,
  workerSessionID: string,
  tool: string,
): Promise<{ readonly parentMission: MissionState; readonly attemptCallID: string }> {
  const workUnit = requireWorkUnitRuntime(tool, runtime);
  const projectID = resolveProjectID(runtime);
  if (projectID === undefined) {
    throw new LocalToolError(tool, "runtime_unavailable", "project id is not wired");
  }
  const parentMission = await workUnit.store.load(projectID, parentSessionID);
  if (parentMission === undefined || !parentMission.active || parentMission.missionID === undefined) {
    throw new LocalToolError(tool, "conflict", "the worker session's parent has no active swarmx mission");
  }
  const nativeMission = await getMission(workUnit.db, projectID, parentSessionID);
  if (nativeMission === null || nativeMission.mission_id !== parentMission.missionID) {
    throw new LocalToolError(tool, "conflict", "the worker session's parent has no active swarmx mission");
  }
  const unit = (await listUnits(workUnit.db, nativeMission.id)).find((candidate) =>
    candidate.dispatch_token === worker.marker.dispatchToken &&
    candidate.cell_id === worker.marker.cellID &&
    candidate.worker_agent === worker.agent.id,
  );
  if (unit === undefined) {
    throw new LocalToolError(tool, "conflict", "the worker prompt is not bound to a dispatched cell in its parent mission");
  }
  if (unit.state === "BOUND" || unit.state === "SUBMITTED") {
    if (unit.worker_session !== workerSessionID) {
      throw new LocalToolError(tool, "conflict", "the dispatch capability is already bound to another worker session");
    }
  } else if (unit.state === "RESERVED") {
    try {
      await workUnit.commands.bindWorker(
        { kind: "coordinator", sessionId: parentSessionID },
        { unitId: unit.id, unitFence: unit.fence, workerSessionId: workerSessionID, workerAgent: worker.agent.id },
      );
    } catch {
      throw new LocalToolError(tool, "conflict", "the dispatch capability is no longer active");
    }
  } else {
    throw new LocalToolError(tool, "conflict", "the dispatch capability is no longer active");
  }
  return { parentMission, attemptCallID: unit.call_id };
}

function requireAssignedAgentName(tool: string, value: unknown, agent: RosterAgent): void {
  if (value !== agent.id && value !== agent.name) {
    throw new LocalToolError(tool, "conflict", "agent_name does not match the caller assigned to this cell");
  }
}

async function nativeProjectScan(
  tool: string,
  native: NonNullable<SwarmxRuntime["workUnit"]>,
  projectID: string,
  message = "cannot verify active project missions",
) {
  try {
    return await listProjectNative(native.db, projectID);
  } catch {
    throw new LocalToolError(tool, "runtime_unavailable", message);
  }
}

async function requireNativeHiveCloseAllowed(
  native: NonNullable<SwarmxRuntime["workUnit"]>,
  projectID: string,
  cellID: string,
): Promise<void> {
  const generations = await nativeProjectScan("hive_close", native, projectID);
  const active = generations.filter((entry) => isLiveMission(entry.mission));
  for (const { units } of active) {
    const cellUnits = units.filter((unit) => unit.cell_id === cellID);
    if (cellUnits.length === 0) continue;
    // Approved-completion exception judged on the LATEST unit only: an older DONE
    // must not authorize closing over newer live work (DONE leaves the live index).
    const latest = cellUnits.reduce((left, right) =>
      right.created_at > left.created_at || (right.created_at === left.created_at && right.attempt_no >= left.attempt_no)
        ? right
        : left);
    if (APPROVED_UNIT_STATES.has(latest.state)) return;
    throw new LocalToolError(
      "hive_close",
      "conflict",
      "active swarmx cells close only through an approved swarm_complete call or an approved review receipt",
    );
  }
  if (active.length > 0) {
    throw new LocalToolError("hive_close", "conflict", "active swarmx cells close only through an approved swarm_complete call");
  }
  if (generations.some(({ units }) => units.some((unit) => unit.cell_id === cellID && LIVE_UNIT_STATES.has(unit.state)))) {
    throw new LocalToolError("hive_close", "conflict", "the cell still has an unrevoked worker attempt");
  }
}

/**
 * Refuses to proceed while the project has live work: any live mission, then
 * live units — narrowed to one cell when `cellID` is given.
 */
async function requireNoActiveScan(
  runtime: SwarmxRuntime,
  tool: string,
  cellID?: string,
): Promise<void> {
  const projectID = resolveProjectID(runtime);
  const cannotVerify = cellID === undefined ? "cannot verify active project missions" : "cannot verify active task attempts";
  if (runtime.workUnit === undefined || projectID === undefined) {
    throw new LocalToolError(tool, "runtime_unavailable", cannotVerify);
  }
  const generations = await nativeProjectScan(tool, runtime.workUnit, projectID, cannotVerify);
  const liveUnits = generations.flatMap(({ units }) => units);
  if (cellID === undefined) {
    // Project-wide scope: no live mission and no live unit may survive.
    if (generations.some((entry) => isLiveMission(entry.mission))) {
      throw new LocalToolError(tool, "conflict", "active swarmx cells close only through an approved swarm_complete call");
    }
    if (liveUnits.some((unit) => LIVE_UNIT_STATES.has(unit.state))) {
      throw new LocalToolError(tool, "conflict", "the project still has unrevoked worker attempts");
    }
    return;
  }
  // Cell scope: only this cell's units gate the call.
  if (liveUnits.some((unit) => unit.cell_id === cellID && LIVE_UNIT_STATES.has(unit.state))) {
    throw new LocalToolError(tool, "conflict", `task ${cellID} has an unrevoked worker attempt`);
  }
}

/**
 * Coordinator = the primary agent that owns the mission session.
 *
 * Ownership is the criterion: any primary agent that opened the live mission
 * for this session coordinates it, whatever its name. The legacy role names
 * stay accepted only for a primary session with no mission yet (a coordinator
 * must be able to sync/read the hive before it starts one). Subagents never
 * coordinate.
 */
async function requireCoordinator(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  tool: string,
): Promise<void> {
  const isPrimary = (await resolveCallerMode(runtime, context, tool)) === "primary";
  const projectID = resolveProjectID(runtime);
  const sessionID = resolveSessionID(runtime, context);
  const mission =
    runtime.workUnit === undefined || projectID === undefined || sessionID === undefined
      ? null
      : await getMission(runtime.workUnit.db, projectID, sessionID);
  const ownsLiveMission = mission !== null && isLiveMission(mission);
  // A closed mission row is not an owner: after `swarm_reset` the legacy role
  // must still be able to recreate the mission, so the fallback keys on "no
  // live mission", not "no mission row".
  const legacyRoleWithoutMission =
    !ownsLiveMission && new Set(["build", "plan", "swarm/swarm-coordinator"]).has(context.agent ?? "");
  if (!isPrimary || (!ownsLiveMission && !legacyRoleWithoutMission)) {
    throw new LocalToolError(tool, "conflict", "only the canonical swarm coordinator may use this tool");
  }
}

export {
  LIVE_UNIT_STATES,
  canonicalProjectRoot,
  isLiveMission,
  latestCellUnit,
  listProjectNative,
  loadRosterEntries,
  nativeEvidence,
  nativeOrphanCandidates,
  nativeProjectScan,
  nativeWorkerUnit,
  requireAssignedAgentName,
  requireAssignedWorkerScope,
  requireCoordinator,
  requireNativeHiveCloseAllowed,
  requireNoActiveScan,
  requireOpenNativeMission,
  requireWorkUnitMissionScope,
  requireWorkUnitRuntime,
  resolveCallerMode,
  resolveProjectID,
  resolveProjectRoot,
  resolveSessionID,
  runToolForSession,
  validateProjectFiles,
  validateProjectRoot,
};
export type { AssignedWorkerScope, NativeEvidence, WorkUnitMissionScope };
