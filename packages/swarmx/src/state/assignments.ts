/**
 * Cell assignment storage: project-scoped assignment documents.
 */
import type { LegacyMissionStateStore } from "./missions";
import { ASSIGNMENT_KEY_PREFIX, isRecord, scanAll } from "./storage";

/** Owner recorded on a mission-scoped assignment. */
export interface AssignmentOwner {
  readonly sessionID: string;
}

/**
 * Lists every cell assignment recorded for a project, sorted by cell id.
 *
 * Read-only: this never falls back to Hive and never writes.
 *
 * @deprecated WorkUnit owns cell assignments; kept as a read-only migration
 * shim for the legacy KV import.
 */
export async function listAssignments(
  store: LegacyMissionStateStore,
  projectID: string,
): Promise<Readonly<Record<string, string>>> {
  const entries = await scanAll(store.storage, `${ASSIGNMENT_KEY_PREFIX}${projectID}:`);
  const pairs: Array<readonly [string, string]> = [];
  for (const entry of entries) {
    if (!isRecord(entry.value)) continue;
    const { cellID, agent } = entry.value;
    if (typeof cellID !== "string" || cellID.length === 0) continue;
    if (typeof agent !== "string" || agent.length === 0) continue;
    pairs.push([cellID, agent]);
  }
  pairs.sort((left, right) => left[0].localeCompare(right[0]));
  return Object.fromEntries(pairs);
}
