import type { RetryCauseRecord } from "../../types.js";
import type { Mission, WorkUnit } from "../schema.js";
import { isRecord } from "../commands/json.js";

export function isRetryCauseRecord(value: unknown): value is RetryCauseRecord {
  if (!isRecord(value)) return false;
  return typeof value.cellID === "string" && value.cellID.length > 0
    && typeof value.epicID === "string" && value.epicID.length > 0
    && typeof value.attempt === "number" && Number.isInteger(value.attempt) && value.attempt > 0
    && typeof value.ts === "string" && value.ts.length > 0
    && (value.failureReason === undefined || typeof value.failureReason === "string")
    && (value.failedCommand === undefined || typeof value.failedCommand === "string")
    && (value.errorExcerpt === undefined || typeof value.errorExcerpt === "string");
}

export function isoTimestamp(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

function parseStoredCauses(mission: Mission): RetryCauseRecord[] {
  if (mission.retry_causes_json === null) return [];
  try {
    const parsed: unknown = JSON.parse(mission.retry_causes_json);
    return Array.isArray(parsed) ? parsed.filter(isRetryCauseRecord) : [];
  } catch {
    return [];
  }
}

function retryCauseFromUnit(mission: Mission, unit: WorkUnit): RetryCauseRecord | null {
  if (unit.retry_of === null || unit.cell_id === null) return null;
  return {
    cellID: unit.cell_id,
    epicID: mission.epic_id ?? "",
    attempt: unit.attempt_no,
    ts: isoTimestamp(unit.updated_at),
    ...(unit.reason === null ? {} : { failureReason: unit.reason }),
  };
}

/** Canonical dedupe identity for a retry cause: `${cellID}|${attempt}|${ts}`. */
export function retryCauseKey(cause: RetryCauseRecord): string {
  return `${cause.cellID}|${cause.attempt}|${cause.ts}`;
}

/** Canonical ordering + cap: ascending (ts, cellID), keeping the most recent 20. */
export function sortRetryCauses(causes: readonly RetryCauseRecord[]): RetryCauseRecord[] {
  return [...causes]
    .sort((left, right) => left.ts.localeCompare(right.ts) || left.cellID.localeCompare(right.cellID))
    .slice(-20);
}

export function mergedRetryCauses(mission: Mission, units: readonly WorkUnit[]): RetryCauseRecord[] {
  const causes = new Map<string, RetryCauseRecord>();
  for (const cause of units.flatMap((unit) => {
    const derived = retryCauseFromUnit(mission, unit);
    return derived === null ? [] : [derived];
  })) {
    causes.set(retryCauseKey(cause), cause);
  }
  for (const cause of parseStoredCauses(mission)) causes.set(retryCauseKey(cause), cause);
  return sortRetryCauses([...causes.values()]);
}
