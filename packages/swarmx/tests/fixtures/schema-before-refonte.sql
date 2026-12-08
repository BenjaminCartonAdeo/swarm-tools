-- Frozen copy of the swarmx work-unit DDL as of fbb16a1 (before refonte B).
-- Do not edit: the upgrade test proves new builds upgrade this database additively.
CREATE TABLE IF NOT EXISTS swarmx_missions (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  session_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  epic_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'CLOSING', 'FINISHED', 'CANCELLED', 'ABANDONED')),
  close_intent TEXT CHECK (close_intent IS NULL OR close_intent IN ('finish', 'cancel', 'abandon')),
  fence INTEGER NOT NULL DEFAULT 0,
  budget_limit REAL,
  legacy_source TEXT,
  mode TEXT,
  budget_policy_json TEXT,
  consolidation_json TEXT,
  retry_causes_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project, session_id, mission_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS swarmx_missions_live_session_uq
  ON swarmx_missions (project, session_id) WHERE state IN ('OPEN', 'CLOSING');
CREATE TABLE IF NOT EXISTS swarmx_work_units (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  mission_pk TEXT NOT NULL,
  call_id TEXT NOT NULL,
  cell_id TEXT,
  idem_key TEXT NOT NULL,
  attempt_no INTEGER NOT NULL,
  retry_of TEXT,
  state TEXT NOT NULL CHECK (state IN ('RESERVED', 'BOUND', 'SUBMITTED', 'IN_REVIEW', 'APPROVED', 'PUBLISHING', 'RETURNING', 'DONE', 'CHANGES_REQUESTED', 'REJECTED', 'CANCELLED', 'ABANDONED', 'REVOKED', 'FAILED')),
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
  reason TEXT,
  error_json TEXT,
  legacy_source TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project, call_id),
  UNIQUE (project, idem_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS swarmx_units_live_cell_uq
  ON swarmx_work_units (project, cell_id)
  WHERE cell_id IS NOT NULL AND state NOT IN ('DONE', 'CHANGES_REQUESTED', 'REJECTED', 'CANCELLED', 'ABANDONED', 'REVOKED', 'FAILED');
CREATE TABLE IF NOT EXISTS swarmx_effects (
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
);
CREATE UNIQUE INDEX IF NOT EXISTS swarmx_effects_unit_kind_uq
  ON swarmx_effects (unit_id, kind);
CREATE TABLE IF NOT EXISTS swarmx_locks (
  name TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  owner_session TEXT NOT NULL,
  fence INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS swarmx_legacy_assignments (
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
);
CREATE TABLE IF NOT EXISTS swarmx_host_identities (
  hostname TEXT PRIMARY KEY,
  host_instance_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS swarmx_downgrade_requests (
  project TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed')),
  requested_at INTEGER NOT NULL,
  completed_at INTEGER,
  cleared_keys INTEGER
);
