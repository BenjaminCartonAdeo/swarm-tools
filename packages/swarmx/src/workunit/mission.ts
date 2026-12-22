import { randomBytes } from "node:crypto";
import type { DatabaseAdapter } from "swarm-mail";
import type { ConsolidationState, MissionMode, RetryCauseRecord } from "../types.js";
import type { Mission, WorkUnit } from "./schema.js";
import { getMissionByPk, MissionFenceConflictError } from "./store.js";
import { isRecord } from "./commands/json.js";
import { retryCauseKey, sortRetryCauses } from "./projection/retry-causes.js";

export { getMissionByPk };

export interface MissionBudgetPolicy {
  total: number;
  perCellIterations: number;
  workerShare: { agent: string; maxFraction: number } | null;
  version: 1;
}

export interface AssignmentRow {
  project: string;
  cell_id: string;
  owner: string | null;
  raw_json: string;
  created_at: number;
  mission_pk: string | null;
  agent: string | null;
  state: string | null;
  updated_at: number | null;
}

export class MissionConflictError extends Error {
  constructor(project: string, sessionId: string) {
    super(`A live mission already exists for ${project}/${sessionId}`);
    this.name = "MissionConflictError";
  }
}

export class MissionPolicyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MissionPolicyValidationError";
  }
}

export class MissionIdValidationError extends Error {
  constructor(missionId: string) {
    super(`Mission id must be canonical (swarmx-<64 lowercase hex>); received ${JSON.stringify(missionId)}`);
    this.name = "MissionIdValidationError";
  }
}

/** Canonical mission ids are `swarmx-` followed by 64 lowercase hex characters (sha256). */
export function isCanonicalMissionId(id: string): boolean {
  return /^swarmx-[0-9a-f]{64}$/.test(id);
}

function generateCanonicalMissionId(): string {
  return `swarmx-${randomBytes(32).toString("hex")}`;
}

function validateBudgetPolicy(policy: MissionBudgetPolicy): void {
  if (policy.version !== 1) throw new MissionPolicyValidationError("Unsupported mission budget policy version");
  if (!Number.isFinite(policy.total) || policy.total < 0) {
    throw new MissionPolicyValidationError("Mission budget total must be finite and nonnegative");
  }
  if (!Number.isFinite(policy.perCellIterations) || policy.perCellIterations < 0) {
    throw new MissionPolicyValidationError("Mission per-cell iterations must be finite and nonnegative");
  }
  if (policy.workerShare !== null && (
    policy.workerShare.agent.trim().length === 0
    || !Number.isFinite(policy.workerShare.maxFraction)
    || policy.workerShare.maxFraction < 0
    || policy.workerShare.maxFraction > 1
  )) {
    throw new MissionPolicyValidationError("Mission worker share requires an agent and a fraction from 0 to 1");
  }
}

function asMission(row: unknown): Mission | null {
  return isRecord(row) ? row as unknown as Mission : null;
}

function asAssignment(row: unknown): AssignmentRow | null {
  return isRecord(row) ? row as unknown as AssignmentRow : null;
}

export async function createMission(
  db: DatabaseAdapter,
  input: {
    project: string;
    sessionId: string;
    missionId?: string;
    /**
     * Migration/fixture escape hatch: legacy rows carry non-canonical mission ids
     * (UUIDs, fixture labels). Normal creation rejects them so a raw UUID can no
     * longer be produced.
     */
    allowNonCanonicalId?: boolean;
    epicId?: string | null;
    mode: MissionMode;
    budgetPolicy: MissionBudgetPolicy;
    /** Repository identity captured at creation; scopes missions by (repo, session). */
    repoIdentity?: string | null;
    consolidation?: ConsolidationState | null;
    retryCauses?: RetryCauseRecord[];
    now?: number;
  },
): Promise<Mission> {
  validateBudgetPolicy(input.budgetPolicy);
  const missionId = input.missionId ?? generateCanonicalMissionId();
  if (!isCanonicalMissionId(missionId) && input.allowNonCanonicalId !== true) {
    throw new MissionIdValidationError(missionId);
  }
  const id = `mission:${input.project}:${input.sessionId}:${missionId}`;
  const now = input.now ?? Date.now();
  try {
    const result = await db.query(
      `INSERT INTO swarmx_missions
        (id, project, session_id, mission_id, epic_id, state, fence, budget_limit, mode,
         budget_policy_json, consolidation_json, retry_causes_json, repo_identity, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, 'OPEN', 0, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM swarmx_missions WHERE project = ? AND session_id = ? AND state IN ('OPEN', 'CLOSING')
       )
       RETURNING *`,
      [
        id, input.project, input.sessionId, missionId, input.epicId ?? null, input.budgetPolicy.total,
        input.mode, JSON.stringify(input.budgetPolicy), input.consolidation == null ? null : JSON.stringify(input.consolidation),
        input.retryCauses === undefined ? null : JSON.stringify(sortRetryCauses(input.retryCauses)),
        input.repoIdentity ?? null, now, now,
        input.project, input.sessionId,
      ],
    );
    const mission = asMission(result.rows[0]);
    if (mission !== null) return mission;
  } catch (error) {
    const live = await db.query(
      "SELECT id FROM swarmx_missions WHERE project = ? AND session_id = ? AND state IN ('OPEN', 'CLOSING') LIMIT 1",
      [input.project, input.sessionId],
    );
    if (live.rows.length > 0) throw new MissionConflictError(input.project, input.sessionId);
    throw error;
  }
  throw new MissionConflictError(input.project, input.sessionId);
}

export async function getMission(
  db: DatabaseAdapter,
  project: string,
  session: string,
  repoIdentity?: string,
): Promise<Mission | null> {
  // Repository identity wins over the opaque host project id: a session may
  // report a worktree path while the mission was created from the parent
  // checkout (plan §3.1).
  if (repoIdentity !== undefined && repoIdentity.length > 0) {
    const scoped = await db.query(
      `SELECT * FROM swarmx_missions WHERE session_id = ? AND repo_identity = ?
       ORDER BY CASE WHEN state IN ('OPEN', 'CLOSING') THEN 0 ELSE 1 END,
         created_at DESC, updated_at DESC, id DESC LIMIT 1`,
      [session, repoIdentity],
    );
    const scopedMission = asMission(scoped.rows[0]);
    if (scopedMission !== null) return scopedMission;
  }
  const result = await db.query(
    `SELECT * FROM swarmx_missions WHERE project = ? AND session_id = ?
     ORDER BY CASE WHEN state IN ('OPEN', 'CLOSING') THEN 0 ELSE 1 END,
       created_at DESC, updated_at DESC, id DESC LIMIT 1`,
    [project, session],
  );
  return asMission(result.rows[0]);
}

export async function listMissions(db: DatabaseAdapter, project: string, session?: string): Promise<Mission[]> {
  const result = session === undefined
    ? await db.query("SELECT * FROM swarmx_missions WHERE project = ? ORDER BY created_at DESC, id DESC", [project])
    : await db.query("SELECT * FROM swarmx_missions WHERE project = ? AND session_id = ? ORDER BY created_at DESC, id DESC", [project, session]);
  return result.rows.flatMap((row) => {
    const mission = asMission(row);
    return mission === null ? [] : [mission];
  });
}

async function updateMission(
  db: DatabaseAdapter,
  input: { missionPk: string; expectedFence: number; now?: number },
  setClause: string,
  values: readonly unknown[],
): Promise<Mission> {
  const result = await db.query(
    `UPDATE swarmx_missions SET ${setClause}, fence = fence + 1, updated_at = ? WHERE id = ? AND fence = ? RETURNING *`,
    [...values, input.now ?? Date.now(), input.missionPk, input.expectedFence],
  );
  const mission = asMission(result.rows[0]);
  if (mission === null) throw new MissionFenceConflictError(input.missionPk, input.expectedFence);
  return mission;
}

export async function updateMissionPolicy(
  db: DatabaseAdapter,
  input: { missionPk: string; expectedFence: number; budgetPolicy: MissionBudgetPolicy; now?: number },
): Promise<Mission> {
  validateBudgetPolicy(input.budgetPolicy);
  return updateMission(db, input, "budget_policy_json = ?, budget_limit = ?", [JSON.stringify(input.budgetPolicy), input.budgetPolicy.total]);
}

export async function setConsolidation(
  db: DatabaseAdapter,
  input: { missionPk: string; expectedFence: number; consolidation: ConsolidationState | null; now?: number },
): Promise<Mission> {
  return updateMission(db, input, "consolidation_json = ?", [input.consolidation === null ? null : JSON.stringify(input.consolidation)]);
}

export async function recordRetryCause(
  db: DatabaseAdapter,
  input: { missionPk: string; expectedFence: number; cause: RetryCauseRecord; now?: number },
): Promise<Mission> {
  const current = await getMissionByPk(db, input.missionPk);
  if (current === null || Number(current.fence) !== input.expectedFence) {
    throw new MissionFenceConflictError(input.missionPk, input.expectedFence);
  }
  let existing: RetryCauseRecord[] = [];
  if (current.retry_causes_json !== null) {
    try {
      const parsed: unknown = JSON.parse(current.retry_causes_json);
      if (Array.isArray(parsed)) existing = parsed as RetryCauseRecord[];
    } catch {
      existing = [];
    }
  }
  const byKey = new Map<string, RetryCauseRecord>(existing.map((cause) => [retryCauseKey(cause), cause]));
  if (!byKey.has(retryCauseKey(input.cause))) byKey.set(retryCauseKey(input.cause), input.cause);
  return updateMission(db, input, "retry_causes_json = ?", [JSON.stringify(sortRetryCauses([...byKey.values()]))]);
}

export async function assignCell(
  db: DatabaseAdapter,
  input: { project: string; cellId: string; missionPk: string; agent: string; ownerSessionId: string; now?: number },
): Promise<AssignmentRow> {
  const now = input.now ?? Date.now();
  const rawJson = JSON.stringify({ ownerSessionId: input.ownerSessionId, agent: input.agent });
  const result = await db.query(
    `INSERT INTO swarmx_legacy_assignments
       (project, cell_id, owner, raw_json, created_at, mission_pk, agent, state, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'assigned', ?)
     ON CONFLICT (project, cell_id) DO UPDATE SET
       owner = excluded.owner, raw_json = excluded.raw_json, mission_pk = excluded.mission_pk,
       agent = excluded.agent, state = 'assigned', updated_at = excluded.updated_at
     RETURNING *`,
    [input.project, input.cellId, input.ownerSessionId, rawJson, now, input.missionPk, input.agent, now],
  );
  const row = asAssignment(result.rows[0]);
  if (row === null) throw new Error("Assignment upsert returned no row");
  return row;
}

export class AssignmentReleaseConflictError extends Error {
  constructor(project: string, cellId: string) {
    super(`Assignment ${project}/${cellId} is not held by the owning mission session`);
    this.name = "AssignmentReleaseConflictError";
  }
}

/**
 * Mission/owner-fenced release: only the live mission that holds the assignment, acting
 * through its owner session, may release it.
 */
export async function releaseAssignment(
  db: DatabaseAdapter,
  input: { project: string; cellId: string; missionPk: string; ownerSessionId: string; now?: number },
): Promise<AssignmentRow> {
  const result = await db.query(
    `UPDATE swarmx_legacy_assignments SET owner = NULL, agent = NULL, state = 'released', updated_at = ?
     WHERE project = ? AND cell_id = ? AND mission_pk = ? AND state = 'assigned'
       AND EXISTS (SELECT 1 FROM swarmx_missions m WHERE m.id = ? AND m.project = ? AND m.session_id = ?
         AND m.state IN ('OPEN', 'CLOSING'))
     RETURNING *`,
    [input.now ?? Date.now(), input.project, input.cellId, input.missionPk, input.missionPk, input.project, input.ownerSessionId],
  );
  const row = asAssignment(result.rows[0]);
  if (row === null) throw new AssignmentReleaseConflictError(input.project, input.cellId);
  return row;
}

export async function updateMissionMode(
  db: DatabaseAdapter,
  input: { missionPk: string; expectedFence: number; mode: MissionMode; now?: number },
): Promise<Mission> {
  if (input.mode !== "dev" && input.mode !== "audit") throw new MissionPolicyValidationError("Unsupported mission mode");
  return updateMission(db, input, "mode = ?", [input.mode]);
}

export async function listUnits(db: DatabaseAdapter, missionPk: string): Promise<WorkUnit[]> {
  const result = await db.query("SELECT * FROM swarmx_work_units WHERE mission_pk = ? ORDER BY created_at, id", [missionPk]);
  return result.rows.flatMap((row) => isRecord(row) ? [row as unknown as WorkUnit] : []);
}
