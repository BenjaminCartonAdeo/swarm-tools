/**
 * Persistence for coordinator-authored cell specs (`swarmx_cell_specs`).
 *
 * One row per Hive cell. `spec_json` holds the full `CellSpec`; `rendered_prompt`
 * is frozen at creation so a plugin reload cannot change what the dispatch gate
 * compares against. Waivers are appended to `waived_json` and are reversible.
 */
import type { DatabaseAdapter } from "swarm-mail";

import type { AgentCapabilities, AgentProtocolMode } from "../roster.js";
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
  /** Canonical roster id frozen with the prompt; null on legacy rows. */
  agentCanonique: string | null;
  /** Capability snapshot frozen with the prompt; null on legacy rows. */
  capabilities: AgentCapabilities | null;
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
  agent_canonique: string | null;
  capabilities_json: string | null;
  waived_json: string;
  created_at: number;
}

/** Save input: `protocolMode` defaults to `native`, new columns default to NULL. */
export type CellSpecInput = Omit<CellSpecRow, "protocolMode" | "agentCanonique" | "capabilities"> & {
  protocolMode?: AgentProtocolMode;
  agentCanonique?: string | null;
  capabilities?: AgentCapabilities | null;
};

/**
 * Adds the `protocol_mode` column to databases created before it existed.
 *
 * The schema migration in `workunit/schema.ts` owns the table, but the column
 * is only read/written here; the guard makes this idempotent and a no-op once
 * the schema declares it. Without the column a legacy row means `native`, the
 * documented backfill.
 */
const ensuredSpecColumns = new WeakSet<object>();
const SPEC_ADDITIVE_COLUMNS = ["protocol_mode", "agent_canonique", "capabilities_json"] as const;

async function ensureSpecColumns(db: DatabaseAdapter): Promise<void> {
  const key = db as unknown as object;
  if (ensuredSpecColumns.has(key)) return;
  const info = await db.query<{ name: string }>("PRAGMA table_info(swarmx_cell_specs)");
  if (info.rows.length === 0) return; // table absent: the caller's INSERT fails as before
  const present = new Set(info.rows.map((column) => column.name));
  for (const column of SPEC_ADDITIVE_COLUMNS) {
    if (!present.has(column)) {
      await db.query(`ALTER TABLE swarmx_cell_specs ADD COLUMN ${column} TEXT`);
    }
  }
  ensuredSpecColumns.add(key);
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

function parseCapabilityProtocol(raw: unknown): AgentProtocolMode | null {
  return raw === "native" || raw === "broker" || raw === "refused" ? raw : null;
}

function parseClosingPath(raw: unknown): AgentCapabilities["closing_path"] | null {
  return raw === "native_swarm_complete" || raw === "broker_worker_result" || raw === "none" ? raw : null;
}

function parseToolList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function parseCapabilities(raw: string | null): AgentCapabilities | null {
  if (raw === null || raw.length === 0) return null;
  const parsed = parseJson(raw, "cell spec capabilities");
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const protocol = parseCapabilityProtocol(record["protocol_mode"]);
  const closing = parseClosingPath(record["closing_path"]);
  if (protocol === null || closing === null) return null;
  return {
    protocol_mode: protocol,
    required_worker_tools: parseToolList(record["required_worker_tools"]),
    missing_worker_tools: parseToolList(record["missing_worker_tools"]),
    closing_path: closing,
  };
}

function toRow(row: CellSpecDbRow): CellSpecRow {
  return {
    cellId: row.cell_id,
    missionPk: row.mission_pk,
    specKey: row.spec_key,
    spec: parseSpec(String(row.spec_json)),
    renderedPrompt: String(row.rendered_prompt),
    protocolMode: parseProtocolMode(row.protocol_mode),
    agentCanonique: row.agent_canonique ?? null,
    capabilities: parseCapabilities(row.capabilities_json ?? null),
    waived: parseWaivers(String(row.waived_json)),
    createdAt: Number(row.created_at),
  };
}

/**
 * Upserts by `cell_id` in one statement; a re-save atomically replaces spec,
 * prompt, mode, canonical agent, capabilities, waivers and timestamp.
 */
export async function saveCellSpec(db: DatabaseAdapter, row: CellSpecInput): Promise<CellSpecRow> {
  await ensureSpecColumns(db);
  const saved: CellSpecRow = {
    ...row,
    protocolMode: row.protocolMode ?? "native",
    agentCanonique: row.agentCanonique ?? null,
    capabilities: row.capabilities ?? null,
  };
  await db.query(
    `INSERT INTO swarmx_cell_specs
       (cell_id, mission_pk, spec_key, spec_json, rendered_prompt, protocol_mode,
        agent_canonique, capabilities_json, waived_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(cell_id) DO UPDATE SET
       mission_pk = excluded.mission_pk,
       spec_key = excluded.spec_key,
       spec_json = excluded.spec_json,
       rendered_prompt = excluded.rendered_prompt,
       protocol_mode = excluded.protocol_mode,
       agent_canonique = excluded.agent_canonique,
       capabilities_json = excluded.capabilities_json,
       waived_json = excluded.waived_json,
       created_at = excluded.created_at`,
    [
      saved.cellId,
      saved.missionPk,
      saved.specKey,
      JSON.stringify(saved.spec),
      saved.renderedPrompt,
      saved.protocolMode,
      saved.agentCanonique,
      saved.capabilities === null ? null : JSON.stringify(saved.capabilities),
      JSON.stringify(saved.waived),
      saved.createdAt,
    ],
  );
  return saved;
}

/**
 * Re-freezes the agent identity of an existing spec in one write: canonical
 * agent, capabilities, protocol mode, rendered prompt and `spec.agent` change
 * together, preserving mission identity, waivers and creation order.
 */
export async function refreezeCellSpec(
  db: DatabaseAdapter,
  input: {
    cellId: string;
    agentCanonique: string;
    capabilities: AgentCapabilities;
    renderedPrompt: string;
  },
): Promise<CellSpecRow | null> {
  const before = await loadCellSpec(db, input.cellId);
  if (before === null) return null;
  return saveCellSpec(db, {
    ...before,
    spec: { ...before.spec, agent: input.agentCanonique },
    renderedPrompt: input.renderedPrompt,
    protocolMode: input.capabilities.protocol_mode,
    agentCanonique: input.agentCanonique,
    capabilities: input.capabilities,
  });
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
