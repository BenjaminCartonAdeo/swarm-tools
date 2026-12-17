import type { DatabaseAdapter } from "swarm-mail";
import type { ProjectPath } from "../../project-path.js";
import type { EffectState, Mission, WorkUnitEffect } from "../schema.js";

export interface ClaimEffectInput {
  effectId: string;
  unitId: string;
  expectedUnitState: "PUBLISHING" | "RETURNING";
  unitFence: number;
  hostInstanceId: string;
  hostname: string;
  pid: number;
}

export interface RecordEffectResultInput {
  effectId: string;
  claimToken: string;
  state: Extract<EffectState, "succeeded" | "unknown" | "failed_optional" | "failed_mandatory" | "orphaned">;
  result?: unknown;
  error?: unknown;
}

export interface RecoverStaleEffectsInput {
  hostInstanceId: string;
  hostname: string;
  isProcessAlive: (pid: number) => boolean;
  /** Restricts recovery and foreign-host reporting to one project's units. */
  project?: string;
}

export interface EffectHostIdentity {
  hostInstanceId: string;
  hostname: string;
  pid: number;
}

export interface HiveCellSnapshot {
  status: string;
  operationId?: string;
  result?: unknown;
  /** Hive `completion_operation_id` persisted when the cell was closed idempotently. */
  completionOperationId?: string | null;
}

/** External ports used by the effect runner. See `DefiniteEffectError` for the error contract. */
export interface WorkUnitEffectPorts {
  /** Returns null when the cell does not exist under the project path. */
  readHiveCell(projectPath: ProjectPath, cellId: string): Promise<HiveCellSnapshot | null>;
  runBackendTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  prepareConsolidation(input: { projectKey: ProjectPath; epicId: string; unitId: string }): Promise<unknown>;
}

export type Outcome = { state: RecordEffectResultInput["state"]; result?: unknown; error?: unknown };

import { isRecord as isRecordValue } from "../commands/json.js";

/** Local contract wrapper delegating to the canonical JSON helper. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return isRecordValue(value);
}

export function effectFromRow(value: unknown): WorkUnitEffect | null {
  return isRecord(value) ? (value as unknown as WorkUnitEffect) : null;
}

export function serialize(value: unknown): string | null {
  if (value === undefined) return null;
  const serialized = JSON.stringify(value);
  return serialized === undefined ? null : serialized;
}

export async function getEffect(db: DatabaseAdapter, effectId: string): Promise<WorkUnitEffect | null> {
  const result = await db.query("SELECT * FROM swarmx_effects WHERE effect_id = ?", [effectId]);
  return effectFromRow(result.rows[0]);
}

export async function getMission(db: DatabaseAdapter, missionPk: string): Promise<Mission | null> {
  const result = await db.query("SELECT * FROM swarmx_missions WHERE id = ?", [missionPk]);
  const row: unknown = result.rows[0];
  return isRecord(row) ? (row as unknown as Mission) : null;
}

/** Returns the stored request object, or null when missing, malformed, or not a JSON object. */
export function parseRequest(effect: WorkUnitEffect): Record<string, unknown> | null {
  if (typeof effect.request_json !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(effect.request_json);
    return isRecord(parsed) && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function errorPayload(error: unknown): unknown {
  return error instanceof Error ? { name: error.name, message: error.message } : { message: String(error) };
}
