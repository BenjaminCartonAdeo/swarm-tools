/**
 * Persistence for coordinator-authored cell specs (`swarmx_cell_specs`).
 *
 * One row per Hive cell. `spec_json` holds the full `CellSpec`; `rendered_prompt`
 * is frozen at creation so a plugin reload cannot change what the dispatch gate
 * compares against. Waivers are appended to `waived_json` and are reversible.
 */
import type { DatabaseAdapter } from "swarm-mail";

import type { AgentProtocolMode } from "../roster.js";
import type { CellSpec } from "../start/types.js";

export interface CellSpecWaiver {
  dependencyId: string;
  reason: string;
  at: number;
}

export interface CellSpecRow {
  cellId: string;
  missionPk: string;
  specKey: string;
  spec: CellSpec;
  renderedPrompt: string;
  /**
   * Worker protocol resolved once at mission creation and frozen with the
   * prompt. Legacy rows (column null) were all native, per the plan backfill.
   */
  protocolMode: AgentProtocolMode;
  waived: CellSpecWaiver[];
  createdAt: number;
}

interface CellSpecDbRow {
  cell_id: string;
  mission_pk: string;
  spec_key: string;
  spec_json: string;
  rendered_prompt: string;
  protocol_mode: string | null;
  waived_json: string;
  created_at: number;
}

/** Save input: `protocolMode` is optional and defaults to `native`. */
export type CellSpecInput = Omit<CellSpecRow, "protocolMode"> & {
  protocolMode?: AgentProtocolMode;
};

/**
 * Adds the `protocol_mode` column to databases created before it existed.
 *
 * The schema migration in `workunit/schema.ts` owns the table, but the column
 * is only read/written here; the guard makes this idempotent and a no-op once
 * the schema declares it. Without the column a legacy row means `native`, the
 * documented backfill.
 */
const ensuredProtocolMode = new WeakSet<object>();

async function ensureProtocolModeColumn(db: DatabaseAdapter): Promise<void> {
  const key = db as unknown as object;
  if (ensuredProtocolMode.has(key)) return;
  const info = await db.query<{ name: string }>("PRAGMA table_info(swarmx_cell_specs)");
  if (info.rows.length === 0) return; // table absent: the caller's INSERT fails as before
  if (!info.rows.some((column) => column.name === "protocol_mode")) {
    await db.query("ALTER TABLE swarmx_cell_specs ADD COLUMN protocol_mode TEXT");
  }
  ensuredProtocolMode.add(key);
}

function parseJson(raw: string, what: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`corrupt ${what} JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseSpec(raw: string): CellSpec {
  const parsed = parseJson(raw, "cell spec");
  if (typeof parsed !== "object" || parsed === null) throw new Error("corrupt cell spec: expected an object");
  return parsed as CellSpec;
}

function parseWaivers(raw: string): CellSpecWaiver[] {
  const parsed = parseJson(raw, "cell spec waiver");
  if (!Array.isArray(parsed)) throw new Error("corrupt cell spec waivers: expected an array");
  return parsed.map((entry: unknown) => {
    const record = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
    return {
      dependencyId: String(record["dependencyId"] ?? ""),
      reason: String(record["reason"] ?? ""),
      at: Number(record["at"] ?? 0),
    };
  });
}

function parseProtocolMode(raw: string | null): AgentProtocolMode {
  return raw === "broker" || raw === "refused" ? raw : "native";
}

function toRow(row: CellSpecDbRow): CellSpecRow {
  return {
    cellId: row.cell_id,
    missionPk: row.mission_pk,
    specKey: row.spec_key,
    spec: parseSpec(String(row.spec_json)),
    renderedPrompt: String(row.rendered_prompt),
    protocolMode: parseProtocolMode(row.protocol_mode),
    waived: parseWaivers(String(row.waived_json)),
    createdAt: Number(row.created_at),
  };
}

/** Upserts by `cell_id`; a re-save replaces spec, prompt, mode, waivers and timestamp. */
export async function saveCellSpec(db: DatabaseAdapter, row: CellSpecInput): Promise<CellSpecRow> {
  await ensureProtocolModeColumn(db);
  const saved: CellSpecRow = { ...row, protocolMode: row.protocolMode ?? "native" };
  await db.query(
    `INSERT INTO swarmx_cell_specs
       (cell_id, mission_pk, spec_key, spec_json, rendered_prompt, protocol_mode, waived_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(cell_id) DO UPDATE SET
       mission_pk = excluded.mission_pk,
       spec_key = excluded.spec_key,
       spec_json = excluded.spec_json,
       rendered_prompt = excluded.rendered_prompt,
       protocol_mode = excluded.protocol_mode,
       waived_json = excluded.waived_json,
       created_at = excluded.created_at`,
    [
      saved.cellId,
      saved.missionPk,
      saved.specKey,
      JSON.stringify(saved.spec),
      saved.renderedPrompt,
      saved.protocolMode,
      JSON.stringify(saved.waived),
      saved.createdAt,
    ],
  );
  return saved;
}

export async function loadCellSpec(db: DatabaseAdapter, cellId: string): Promise<CellSpecRow | null> {
  const result = await db.query<CellSpecDbRow>("SELECT * FROM swarmx_cell_specs WHERE cell_id = ?", [cellId]);
  const row = result.rows[0];
  return row === undefined ? null : toRow(row);
}

export async function listCellSpecs(db: DatabaseAdapter, missionPk: string): Promise<CellSpecRow[]> {
  const result = await db.query<CellSpecDbRow>(
    "SELECT * FROM swarmx_cell_specs WHERE mission_pk = ? ORDER BY created_at ASC, cell_id ASC",
    [missionPk],
  );
  return result.rows.map(toRow);
}

/**
 * Adds or revokes a dependency waiver. Adding the same dependency again replaces
 * the earlier entry; `revoke` removes it. Returns null when the cell has no spec.
 */
export async function setWaiver(
  db: DatabaseAdapter,
  input: { cellId: string; dependencyId: string; reason: string; revoke?: boolean; now?: number },
): Promise<CellSpecRow | null> {
  const before = await loadCellSpec(db, input.cellId);
  if (before === null) return null;

  const withoutDependency = before.waived.filter((entry) => entry.dependencyId !== input.dependencyId);
  if (input.revoke === true) {
    const next: CellSpecRow = { ...before, waived: withoutDependency };
    return saveCellSpec(db, next);
  }

  const reason = input.reason.trim();
  if (reason.length === 0) throw new Error(`waiver for ${input.dependencyId} needs a non-empty reason`);
  const next: CellSpecRow = {
    ...before,
    waived: [...withoutDependency, { dependencyId: input.dependencyId, reason, at: input.now ?? Date.now() }],
  };
  return saveCellSpec(db, next);
}
