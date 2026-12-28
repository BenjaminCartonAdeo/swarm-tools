import type { DatabaseAdapter } from "swarm-mail";
import type { SwarmxEventActor, SwarmxEventType, SwarmxReasonCode } from "../session-events.js";
import type { MissionMode } from "../types.js";

export type WorkUnitState =
  | "RESERVED"
  | "BOUND"
  | "SUBMITTED"
  | "IN_REVIEW"
  | "REVIEW_BLOCKED"
  | "APPROVED"
  | "PUBLISHING"
  | "RETURNING"
  | "DONE"
  | "CHANGES_REQUESTED"
  | "REJECTED"
  | "CANCELLED"
  | "ABANDONED"
  | "REVOKED"
  | "FAILED";

export const TERMINAL_WORK_UNIT_STATES = [
  "DONE",
  "CHANGES_REQUESTED",
  "REJECTED",
  "CANCELLED",
  "ABANDONED",
  "REVOKED",
  "FAILED",
] as const satisfies readonly WorkUnitState[];

export type MissionState = "OPEN" | "CLOSING" | "FINISHED" | "CLOSED_INCOMPLETE" | "CANCELLED" | "ABANDONED";
export type MissionOutcome = "delivered" | "incomplete" | "cancelled" | "abandoned";
export type CloseIntent = "finish" | "cancel" | "abandon";
export type EffectState =
  | "pending"
  | "in_flight"
  | "succeeded"
  | "unknown"
  | "failed_optional"
  | "failed_mandatory"
  | "orphaned";
export type EffectKind = "backend_complete" | "backend_feedback" | "consolidate" | `followup:${number}` | "hive_start";

export interface TransitionFence {
  unitId: string;
  expectedState: WorkUnitState;
  unitFence: number;
}

export const LEGAL_WORK_UNIT_TRANSITIONS = {
  RESERVED: ["BOUND", "FAILED", "REVOKED", "CANCELLED", "ABANDONED"],
  BOUND: ["SUBMITTED", "FAILED", "REVOKED", "CANCELLED", "ABANDONED"],
  SUBMITTED: ["IN_REVIEW", "REVOKED", "CANCELLED", "ABANDONED"],
  IN_REVIEW: ["APPROVED", "RETURNING", "REJECTED", "REVIEW_BLOCKED", "CANCELLED", "ABANDONED"],
  REVIEW_BLOCKED: ["IN_REVIEW", "CANCELLED", "ABANDONED"],
  APPROVED: ["PUBLISHING", "CANCELLED", "ABANDONED"],
  PUBLISHING: ["DONE", "FAILED"],
  RETURNING: ["CHANGES_REQUESTED", "FAILED"],
  DONE: [],
  CHANGES_REQUESTED: [],
  REJECTED: [],
  CANCELLED: [],
  ABANDONED: [],
  REVOKED: [],
  FAILED: [],
} as const satisfies Readonly<Record<WorkUnitState, readonly WorkUnitState[]>>;

export interface Mission {
  id: string;
  project: string;
  session_id: string;
  mission_id: string;
  epic_id: string | null;
  state: MissionState;
  close_intent: CloseIntent | null;
  fence: number;
  budget_limit: number | null;
  legacy_source: string | null;
  mode: MissionMode | null;
  budget_policy_json: string | null;
  consolidation_json: string | null;
  retry_causes_json: string | null;
  /** Start flags and plan metadata (Design §3.11); null for missions created before refonte B. */
  meta_json?: string | null;
  /** Stable repository identity captured at mission start; null when unknown. */
  repo_identity: string | null;
  /** Terminal outcome detail recorded at close; null while the mission runs. */
  outcome: MissionOutcome | null;
  /** Grace window applied when closing; null when the default applies. */
  close_grace_ms: number | null;
  created_at: number;
  updated_at: number;
}

export interface WorkUnit {
  id: string;
  project: string;
  mission_pk: string;
  call_id: string;
  cell_id: string | null;
  idem_key: string;
  attempt_no: number;
  retry_of: string | null;
  state: WorkUnitState;
  fence: number;
  dispatch_token: string | null;
  worker_session: string | null;
  worker_agent: string | null;
  budget_charge: number | null;
  evidence_hash: string | null;
  diff_hash: string | null;
  evidence_json: string | null;
  review_verdict: string | null;
  review_by: string | null;
  review_feedback_json: string | null;
  verification_receipt_json: string | null;
  /** SHA-256 of the scoped diff validated at review start; feedback refuses a drifted diff. */
  review_diff_hash: string | null;
  /** Deadline (Unix ms) of the open review; past it a review is blocked as timed out. */
  review_deadline_at: number | null;
  /** Latest worker amendment of the submitted file list; evidence columns stay immutable. */
  completion_amendment_json: string | null;
  reason: string | null;
  /** Closed reason code of the last transition (free text stays in `reason`). */
  reason_code: SwarmxReasonCode | null;
  /** Lease/heartbeat bookkeeping for live dispatch; null when the unit is not leased. */
  lease_expires_at: number | null;
  heartbeat_at: number | null;
  /** How the completion was delivered (tool name); null when no worker completed it. */
  completion_source: string | null;
  /** Worker protocol version negotiated at dispatch; null for legacy units. */
  protocol_mode: string | null;
  error_json: string | null;
  legacy_source: string | null;
  created_at: number;
  updated_at: number;
}

export interface WorkUnitEffect {
  effect_id: string;
  unit_id: string;
  kind: EffectKind;
  mandatory: boolean;
  operation_id: string | null;
  unit_fence: number;
  state: EffectState;
  attempt: number;
  claim_token: string | null;
  host_instance_id: string | null;
  claimed_hostname: string | null;
  claimed_by_pid: number | null;
  claimed_at: number | null;
  result_json: string | null;
  error_json: string | null;
  request_json: string | null;
  updated_at: number;
}

/** One row of the append-only WorkUnit event ledger (`swarmx_events`). */
export interface SwarmxEvent {
  event_id: string;
  mission_pk: string;
  unit_id: string | null;
  cell_id: string | null;
  type: SwarmxEventType;
  code: SwarmxReasonCode | null;
  actor: SwarmxEventActor | null;
  payload_json: string | null;
  at: number;
  correlation_id: string | null;
}

/** Stable per-hostname instance id shared by plugin setup and CLI recovery. */
export const HOST_IDENTITIES_DDL = `CREATE TABLE IF NOT EXISTS swarmx_host_identities (
    hostname TEXT PRIMARY KEY,
    host_instance_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`;

/**
 * Workspace identity shape of `swarmx_workspace_paths`.
 *
 * One row per worktree path ever seen, keyed by path; `repo_identity` groups
 * every worktree of a clone. Kept as a constant because the P0 shell migration
 * has to rebuild the exact same table.
 */
const WORKSPACE_PATHS_DDL = `CREATE TABLE IF NOT EXISTS swarmx_workspace_paths (
    path TEXT PRIMARY KEY,
    repo_identity TEXT NOT NULL,
    worktree_name TEXT,
    is_primary INTEGER NOT NULL CHECK (is_primary IN (0, 1)),
    last_seen_at INTEGER NOT NULL
  )`;

/**
 * Projection states of a mission cell (`swarmx_cell_projection`).
 *
 * The projection is the local mirror of the Hive cells a mission owns: the
 * close barrier can only be atomic if it reads a table in the mission's own
 * database. `waived` is reserved for an explicit review waiver.
 */
export type CellProjectionState =
  | "not_started"
  | "in_progress"
  | "submitted"
  | "review"
  | "approved"
  | "publishing"
  | "returning"
  | "done"
  | "changes_requested"
  | "rejected"
  | "failed"
  | "cancelled"
  | "abandoned"
  | "revoked"
  | "waived";

/** Terminal projection states: no further work is expected for the cell. */
export const TERMINAL_CELL_PROJECTION_STATES = [
  "done",
  "changes_requested",
  "rejected",
  "failed",
  "cancelled",
  "abandoned",
  "revoked",
  "waived",
] as const satisfies readonly CellProjectionState[];

/** Projection states that count as delivered work (a finish may say FINISHED). */
export const DELIVERED_CELL_PROJECTION_STATES = ["done", "waived"] as const satisfies readonly CellProjectionState[];

/** One row of `swarmx_cell_projection`. */
export interface MissionCellProjection {
  mission_pk: string;
  cell_id: string;
  state: CellProjectionState;
  reason_code: string | null;
  updated_at: number;
}

/** Mission row shape; kept as a constant because the state CHECK is migrated in place. */
const MISSIONS_DDL = `CREATE TABLE IF NOT EXISTS swarmx_missions (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    session_id TEXT NOT NULL,
    mission_id TEXT NOT NULL,
    epic_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('OPEN', 'CLOSING', 'FINISHED', 'CLOSED_INCOMPLETE', 'CANCELLED', 'ABANDONED')),
    close_intent TEXT CHECK (close_intent IS NULL OR close_intent IN ('finish', 'cancel', 'abandon')),
    fence INTEGER NOT NULL DEFAULT 0,
    budget_limit REAL,
    legacy_source TEXT,
    mode TEXT,
    budget_policy_json TEXT,
    consolidation_json TEXT,
    retry_causes_json TEXT,
    meta_json TEXT,
    repo_identity TEXT,
    outcome TEXT,
    close_grace_ms INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (project, session_id, mission_id)
  )`;

const MISSION_INDEX_DDL = [
  `CREATE UNIQUE INDEX IF NOT EXISTS swarmx_missions_live_session_uq
    ON swarmx_missions (project, session_id) WHERE state IN ('OPEN', 'CLOSING')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS swarmx_missions_live_repo_session_uq
    ON swarmx_missions (repo_identity, session_id)
    WHERE state IN ('OPEN', 'CLOSING') AND repo_identity IS NOT NULL`,
] as const;

const WORK_UNITS_DDL = `CREATE TABLE IF NOT EXISTS swarmx_work_units (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    mission_pk TEXT NOT NULL,
    call_id TEXT NOT NULL,
    cell_id TEXT,
    idem_key TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    retry_of TEXT,
    state TEXT NOT NULL CHECK (state IN ('RESERVED', 'BOUND', 'SUBMITTED', 'IN_REVIEW', 'REVIEW_BLOCKED', 'APPROVED', 'PUBLISHING', 'RETURNING', 'DONE', 'CHANGES_REQUESTED', 'REJECTED', 'CANCELLED', 'ABANDONED', 'REVOKED', 'FAILED')),
    fence INTEGER NOT NULL DEFAULT 0,
    dispatch_token TEXT,
    worker_session TEXT,
    worker_agent TEXT,
    budget_charge REAL,
    evidence_hash TEXT,
    diff_hash TEXT,
    evidence_json TEXT,
    review_verdict TEXT,
    review_by TEXT,
    review_feedback_json TEXT,
    verification_receipt_json TEXT,
    completion_amendment_json TEXT,
    review_diff_hash TEXT,
    review_deadline_at INTEGER,
    reason TEXT,
    reason_code TEXT,
    lease_expires_at INTEGER,
    heartbeat_at INTEGER,
    completion_source TEXT,
    protocol_mode TEXT,
    error_json TEXT,
    legacy_source TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (project, call_id),
    UNIQUE (project, idem_key)
  )`;

const WORK_UNITS_LIVE_CELL_INDEX_DDL = `CREATE UNIQUE INDEX IF NOT EXISTS swarmx_units_live_cell_uq
    ON swarmx_work_units (project, cell_id)
    WHERE cell_id IS NOT NULL AND state NOT IN ('DONE', 'CHANGES_REQUESTED', 'REJECTED', 'CANCELLED', 'ABANDONED', 'REVOKED', 'FAILED')`;

const schemaStatements = [
  MISSIONS_DDL,
  MISSION_INDEX_DDL[0],
  WORKSPACE_PATHS_DDL,
  WORK_UNITS_DDL,
  WORK_UNITS_LIVE_CELL_INDEX_DDL,
  `CREATE TABLE IF NOT EXISTS swarmx_effects (
    effect_id TEXT PRIMARY KEY,
    unit_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    mandatory INTEGER NOT NULL CHECK (mandatory IN (0, 1)),
    operation_id TEXT,
    unit_fence INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'in_flight', 'succeeded', 'unknown', 'failed_optional', 'failed_mandatory', 'orphaned')),
    attempt INTEGER NOT NULL DEFAULT 0,
    claim_token TEXT,
    host_instance_id TEXT,
    claimed_hostname TEXT,
    claimed_by_pid INTEGER,
    claimed_at INTEGER,
    result_json TEXT,
    error_json TEXT,
    request_json TEXT,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS swarmx_effects_unit_kind_uq
    ON swarmx_effects (unit_id, kind)`,
  `CREATE TABLE IF NOT EXISTS swarmx_locks (
    name TEXT PRIMARY KEY,
    token TEXT NOT NULL,
    owner_session TEXT NOT NULL,
    fence INTEGER NOT NULL,
    acquired_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS swarmx_legacy_assignments (
    project TEXT NOT NULL,
    cell_id TEXT NOT NULL,
    owner TEXT,
    raw_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    mission_pk TEXT,
    agent TEXT,
    state TEXT,
    updated_at INTEGER,
    PRIMARY KEY (project, cell_id)
  )`,
  HOST_IDENTITIES_DDL,
  `CREATE TABLE IF NOT EXISTS swarmx_downgrade_requests (
    project TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('pending', 'completed')),
    requested_at INTEGER NOT NULL,
    completed_at INTEGER,
    cleared_keys INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS swarmx_cell_specs (
    cell_id TEXT PRIMARY KEY, mission_pk TEXT NOT NULL, spec_key TEXT NOT NULL,
    spec_json TEXT NOT NULL, rendered_prompt TEXT NOT NULL,
    protocol_mode TEXT, agent_canonique TEXT, capabilities_json TEXT,
    waived_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS swarmx_mission_drafts (
    project TEXT NOT NULL, session_id TEXT NOT NULL, hash TEXT NOT NULL,
    draft_json TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (project, session_id)
  )`,
  `CREATE TABLE IF NOT EXISTS swarmx_events (
    event_id TEXT PRIMARY KEY,
    mission_pk TEXT NOT NULL,
    unit_id TEXT,
    cell_id TEXT,
    type TEXT NOT NULL,
    code TEXT,
    actor TEXT,
    payload_json TEXT,
    at INTEGER NOT NULL,
    correlation_id TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS swarmx_events_mission_at
    ON swarmx_events (mission_pk, at)`,
  `CREATE INDEX IF NOT EXISTS swarmx_events_unit_at
    ON swarmx_events (unit_id, at)`,
  `CREATE TABLE IF NOT EXISTS swarmx_waivers (
    waiver_id TEXT PRIMARY KEY,
    mission_pk TEXT NOT NULL,
    unit_id TEXT,
    cell_id TEXT,
    kind TEXT NOT NULL,
    reason TEXT NOT NULL,
    actor TEXT,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS swarmx_checkpoints (
    checkpoint_id TEXT PRIMARY KEY,
    mission_pk TEXT NOT NULL,
    unit_id TEXT,
    label TEXT,
    state_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS swarmx_cell_projection (
    mission_pk TEXT NOT NULL,
    cell_id TEXT NOT NULL,
    state TEXT NOT NULL,
    reason_code TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (mission_pk, cell_id)
  )`,
] as const;

type UpgradableColumn =
  | {
      table: "swarmx_missions";
      column:
        | "epic_id"
        | "mode"
        | "budget_policy_json"
        | "consolidation_json"
        | "retry_causes_json"
        | "meta_json"
        | "repo_identity"
        | "outcome";
      ddl: "TEXT";
    }
  | { table: "swarmx_missions"; column: "close_grace_ms"; ddl: "INTEGER" }
  | { table: "swarmx_effects"; column: "request_json"; ddl: "TEXT" }
  | {
      table: "swarmx_work_units";
      column:
        | "completion_amendment_json"
        | "review_diff_hash"
        | "reason_code"
        | "completion_source"
        | "protocol_mode";
      ddl: "TEXT";
    }
  | { table: "swarmx_work_units"; column: "lease_expires_at" | "heartbeat_at" | "review_deadline_at"; ddl: "INTEGER" }
  | { table: "swarmx_cell_specs"; column: "protocol_mode" | "agent_canonique" | "capabilities_json"; ddl: "TEXT" }
  | { table: "swarmx_legacy_assignments"; column: "mission_pk" | "agent" | "state"; ddl: "TEXT" }
  | { table: "swarmx_legacy_assignments"; column: "updated_at"; ddl: "INTEGER" };

const upgradableColumns: readonly UpgradableColumn[] = [
  { table: "swarmx_missions", column: "epic_id", ddl: "TEXT" },
  { table: "swarmx_missions", column: "mode", ddl: "TEXT" },
  { table: "swarmx_missions", column: "budget_policy_json", ddl: "TEXT" },
  { table: "swarmx_missions", column: "consolidation_json", ddl: "TEXT" },
  { table: "swarmx_missions", column: "retry_causes_json", ddl: "TEXT" },
  { table: "swarmx_missions", column: "meta_json", ddl: "TEXT" },
  { table: "swarmx_missions", column: "repo_identity", ddl: "TEXT" },
  { table: "swarmx_missions", column: "outcome", ddl: "TEXT" },
  { table: "swarmx_missions", column: "close_grace_ms", ddl: "INTEGER" },
  { table: "swarmx_effects", column: "request_json", ddl: "TEXT" },
  { table: "swarmx_work_units", column: "completion_amendment_json", ddl: "TEXT" },
  { table: "swarmx_work_units", column: "review_diff_hash", ddl: "TEXT" },
  { table: "swarmx_work_units", column: "reason_code", ddl: "TEXT" },
  { table: "swarmx_work_units", column: "lease_expires_at", ddl: "INTEGER" },
  { table: "swarmx_work_units", column: "heartbeat_at", ddl: "INTEGER" },
  { table: "swarmx_work_units", column: "review_deadline_at", ddl: "INTEGER" },
  { table: "swarmx_work_units", column: "completion_source", ddl: "TEXT" },
  { table: "swarmx_work_units", column: "protocol_mode", ddl: "TEXT" },
  { table: "swarmx_cell_specs", column: "protocol_mode", ddl: "TEXT" },
  { table: "swarmx_cell_specs", column: "agent_canonique", ddl: "TEXT" },
  { table: "swarmx_cell_specs", column: "capabilities_json", ddl: "TEXT" },
  { table: "swarmx_legacy_assignments", column: "mission_pk", ddl: "TEXT" },
  { table: "swarmx_legacy_assignments", column: "agent", ddl: "TEXT" },
  { table: "swarmx_legacy_assignments", column: "state", ddl: "TEXT" },
  { table: "swarmx_legacy_assignments", column: "updated_at", ddl: "INTEGER" },
];

/** Adds a nullable column when missing. Identifiers come only from the internal literal union. */
async function ensureColumn<C extends UpgradableColumn>(
  db: DatabaseAdapter,
  table: C["table"],
  column: C["column"],
  ddl: C["ddl"],
): Promise<void> {
  const columns = await db.query(`PRAGMA table_info(${table})`);
  const present = columns.rows.some(
    (row) => typeof row === "object" && row !== null && "name" in row && Reflect.get(row, "name") === column,
  );
  if (!present) {
    await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

/** Column names of an internal table; empty when the table does not exist. */
async function tableColumns(db: DatabaseAdapter, table: string): Promise<string[]> {
  const result = await db.query(`PRAGMA table_info(${table})`);
  return result.rows.flatMap((row) => {
    if (typeof row !== "object" || row === null) return [];
    const name = Reflect.get(row, "name");
    return typeof name === "string" ? [name] : [];
  });
}

/**
 * Rebuilds the P0 shell shape of `swarmx_workspace_paths` into the workspace
 * identity shape.
 *
 * P0 created `(mission_pk, unit_id, kind, path, created_at)` keyed by
 * `(mission_pk, kind, path)`. `CREATE TABLE IF NOT EXISTS` is a no-op on such a
 * database, so without this explicit migration the identity shape never
 * applies and the `repo_identity` index throws "no such column". Paths whose
 * mission already knows its repository identity are salvaged; the shell is
 * kept as `swarmx_workspace_paths_legacy` (or dropped when nothing remains).
 *
 * Runs after the additive column upgrade so `swarmx_missions.repo_identity`
 * exists even on a pre-refonte database.
 */
async function migrateWorkspacePathsShell(db: DatabaseAdapter): Promise<void> {
  const columns = await tableColumns(db, "swarmx_workspace_paths");
  // Absent (fresh database) or already the identity shape: nothing to migrate.
  if (columns.length === 0 || columns.includes("repo_identity")) return;
  await db.exec(`ALTER TABLE swarmx_workspace_paths RENAME TO swarmx_workspace_paths_legacy`);
  await db.exec(WORKSPACE_PATHS_DDL);
  await db.exec(
    `INSERT OR IGNORE INTO swarmx_workspace_paths (path, repo_identity, worktree_name, is_primary, last_seen_at)
       SELECT legacy.path, MAX(missions.repo_identity), NULL, 0, MAX(legacy.created_at)
         FROM swarmx_workspace_paths_legacy AS legacy
         JOIN swarmx_missions AS missions ON missions.id = legacy.mission_pk
        WHERE missions.repo_identity IS NOT NULL
        GROUP BY legacy.path`,
  );
  const leftover = await db.query(`SELECT COUNT(path) AS remaining FROM swarmx_workspace_paths_legacy`);
  const row = leftover.rows[0];
  const remaining = typeof row === "object" && row !== null ? Number(Reflect.get(row, "remaining")) : 0;
  if (remaining === 0) await db.exec(`DROP TABLE swarmx_workspace_paths_legacy`);
}

/**
 * Widens the `swarmx_missions.state` CHECK to include `CLOSED_INCOMPLETE`.
 *
 * SQLite cannot alter a CHECK constraint, so a pre-P2 database is rebuilt in
 * place: the shared columns are copied and the indexes recreated. Fresh
 * databases already have the wide CHECK and skip the rebuild.
 */
async function migrateMissionStateCheck(db: DatabaseAdapter): Promise<void> {
  const result = await db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'swarmx_missions'");
  const row: unknown = result.rows[0];
  const sql = typeof row === "object" && row !== null ? Reflect.get(row, "sql") : undefined;
  if (typeof sql !== "string" || sql.includes("CLOSED_INCOMPLETE")) return;
  const legacyColumns = await tableColumns(db, "swarmx_missions");
  await db.exec("ALTER TABLE swarmx_missions RENAME TO swarmx_missions_legacy");
  await db.exec(MISSIONS_DDL);
  const columns = (await tableColumns(db, "swarmx_missions")).filter((column) => legacyColumns.includes(column));
  const columnList = columns.join(", ");
  await db.exec(
    `INSERT INTO swarmx_missions (${columnList}) SELECT ${columnList} FROM swarmx_missions_legacy`,
  );
  await db.exec("DROP TABLE swarmx_missions_legacy");
  for (const statement of MISSION_INDEX_DDL) {
    await db.exec(statement);
  }
}

/**
 * Widens the `swarmx_work_units.state` CHECK to include `REVIEW_BLOCKED`.
 *
 * SQLite cannot alter a CHECK constraint: a database created before P3 keeps
 * the narrow CHECK and rejects every REVIEW_BLOCKED transition even though the
 * column exists. The table is rebuilt in place (shared columns copied, the live
 * cell index recreated); fresh databases already carry the wide CHECK.
 */
async function migrateWorkUnitStateCheck(db: DatabaseAdapter): Promise<void> {
  const result = await db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'swarmx_work_units'");
  const row: unknown = result.rows[0];
  const sql = typeof row === "object" && row !== null ? Reflect.get(row, "sql") : undefined;
  if (typeof sql !== "string" || sql.includes("REVIEW_BLOCKED")) return;
  const legacyColumns = await tableColumns(db, "swarmx_work_units");
  await db.exec("ALTER TABLE swarmx_work_units RENAME TO swarmx_work_units_legacy");
  await db.exec(WORK_UNITS_DDL);
  const columns = (await tableColumns(db, "swarmx_work_units")).filter((column) => legacyColumns.includes(column));
  const columnList = columns.join(", ");
  await db.exec(
    `INSERT INTO swarmx_work_units (${columnList}) SELECT ${columnList} FROM swarmx_work_units_legacy`,
  );
  await db.exec("DROP TABLE swarmx_work_units_legacy");
  await db.exec(WORK_UNITS_LIVE_CELL_INDEX_DDL);
}

export async function ensureWorkUnitSchema(db: DatabaseAdapter): Promise<void> {
  for (const statement of schemaStatements) {
    await db.exec(statement);
  }
  for (const entry of upgradableColumns) {
    await ensureColumn(db, entry.table, entry.column, entry.ddl);
  }
  // Reshape the P0 shell before any index references the identity columns.
  await migrateWorkspacePathsShell(db);
  // P2 widened the mission state CHECK; rebuild legacy databases once.
  await migrateMissionStateCheck(db);
  // P3 added REVIEW_BLOCKED to the work unit state CHECK.
  await migrateWorkUnitStateCheck(db);
  // Repository scoping index: created after the additive column upgrade so a
  // pre-refonte database (no repo_identity yet) still opens.
  await db.exec(MISSION_INDEX_DDL[1]);
  await db.exec(
    `CREATE INDEX IF NOT EXISTS swarmx_workspace_paths_repo_idx
       ON swarmx_workspace_paths (repo_identity)`,
  );
}
