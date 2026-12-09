/**
 * One pending mission draft per (project, session) in `swarmx_mission_drafts`.
 *
 * The draft is the parsed `MissionDraft` (Task 20) kept as opaque JSON at this
 * layer; `hash` is the confirmation token the coordinator passes back. No TTL:
 * a new draft overwrites the old one, creation deletes it.
 */
import type { DatabaseAdapter } from "swarm-mail";

export interface MissionDraftRow {
  project: string;
  sessionId: string;
  hash: string;
  draft: unknown;
  createdAt: number;
}

interface MissionDraftDbRow {
  project: string;
  session_id: string;
  hash: string;
  draft_json: string;
  created_at: number;
}

function parseDraft(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`corrupt mission draft JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function toRow(row: MissionDraftDbRow): MissionDraftRow {
  return {
    project: row.project,
    sessionId: row.session_id,
    hash: row.hash,
    draft: parseDraft(String(row.draft_json)),
    createdAt: Number(row.created_at),
  };
}

/** Upserts on (project, session_id): the newest draft replaces the previous one. */
export async function saveDraft(db: DatabaseAdapter, row: MissionDraftRow): Promise<MissionDraftRow> {
  const draftJson = JSON.stringify(row.draft ?? null);
  await db.query(
    `INSERT INTO swarmx_mission_drafts (project, session_id, hash, draft_json, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project, session_id) DO UPDATE SET
       hash = excluded.hash,
       draft_json = excluded.draft_json,
       created_at = excluded.created_at`,
    [row.project, row.sessionId, row.hash, draftJson, row.createdAt],
  );
  return row;
}

export async function loadDraft(
  db: DatabaseAdapter,
  project: string,
  sessionId: string,
): Promise<MissionDraftRow | null> {
  const result = await db.query<MissionDraftDbRow>(
    "SELECT * FROM swarmx_mission_drafts WHERE project = ? AND session_id = ?",
    [project, sessionId],
  );
  const row = result.rows[0];
  return row === undefined ? null : toRow(row);
}

/** Returns true when a draft was removed, false when there was none. */
export async function deleteDraft(db: DatabaseAdapter, project: string, sessionId: string): Promise<boolean> {
  const existing = await loadDraft(db, project, sessionId);
  if (existing === null) return false;
  await db.query("DELETE FROM swarmx_mission_drafts WHERE project = ? AND session_id = ?", [project, sessionId]);
  return true;
}
