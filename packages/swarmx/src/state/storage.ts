/**
 * Storage keys, scan primitives and validation helpers shared by the state
 * modules. No mission or ledger semantics live here.
 */
import { isRecord as isRecordValue } from "../workunit/commands/json.js";

/** Local contract wrapper delegating to the canonical JSON helper. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return isRecordValue(value);
}


/** Prefix of mission documents. */
export const MISSION_KEY_PREFIX = "mission:";

/** Prefix of dispatch ledger entries. */
export const ATTEMPT_KEY_PREFIX = "attempt:";

/** Prefix of cell assignments. */
export const ASSIGNMENT_KEY_PREFIX = "assignment:";

/** Prefix of budget documents. */
export const BUDGET_KEY_PREFIX = "budget:";

/** Storage key of a mission document. */
export function missionKey(projectID: string, sessionID: string): string {
  return `${MISSION_KEY_PREFIX}${projectID}:${sessionID}`;
}

/** Storage key of a dispatch ledger entry. */
export function attemptKey(projectID: string, callID: string): string {
  return `${ATTEMPT_KEY_PREFIX}${projectID}:${callID}`;
}

/** Storage key of a cell assignment. */
export function assignmentKey(projectID: string, cellID: string): string {
  return `${ASSIGNMENT_KEY_PREFIX}${projectID}:${cellID}`;
}

/** Storage key of a budget document. */
export function budgetKey(projectID: string, sessionID: string): string {
  return `${BUDGET_KEY_PREFIX}${projectID}:${sessionID}`;
}

export interface MissionScanOptions {
  readonly prefix: string;
  readonly after?: string;
  readonly limit?: number;
}

export interface MissionScanEntry {
  readonly key: string;
  readonly value: unknown;
}

export interface MissionScanResult {
  readonly entries: readonly MissionScanEntry[];
  readonly next?: string;
}

/**
 * Narrow storage view needed by the mission store (matches `ctx.storage`).
 *
 * The real domain is `get/set/remove/scan` — there is no `delete` and no
 * `list`, and every method is async.
 */
export interface MissionStorageLike {
  get(key: string): Promise<unknown | undefined>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  scan(options: MissionScanOptions): Promise<MissionScanResult>;
}

/** Prefix of the project-scoped build/test lock. */
const BUILD_LOCK_PREFIX = "build-lock:";

/** Storage key of the project-scoped build/test lock. */
export function buildLockKey(projectID: string): string {
  return `${BUILD_LOCK_PREFIX}${projectID}`;
}

/** Scans every page of `prefix`, bounded against a misbehaving storage. */
export async function scanAll(
  storage: MissionStorageLike,
  prefix: string,
): Promise<MissionScanEntry[]> {
  const entries: MissionScanEntry[] = [];
  let after: string | undefined;
  // Bounded to avoid an infinite loop if a storage implementation misbehaves.
  for (let page = 0; page < 10_000; page += 1) {
    const result = await storage.scan(after === undefined ? { prefix } : { prefix, after });
    entries.push(...result.entries);
    if (result.next === undefined || result.entries.length === 0) break;
    after = result.next;
  }
  return entries;
}
