/**
 * Dispatch ledger reads and mission-cell projections derived from attempts.
 */
import type {
  DispatchAttempt,
  MissionCellSelectorInput,
  MissionCellSnapshot,
  MissionCellStatus,
  MissionState,
} from "../types";
import type { LegacyMissionStateStore } from "./missions";
import { ATTEMPT_KEY_PREFIX, isRecord, scanAll } from "./storage";

/** Checks whether a ledger entry belongs to the given mission generation. */
export function attemptBelongsToMission(
  attempt: DispatchAttempt,
  mission: Pick<MissionState, "missionID" | "createdAt" | "sessionID">,
): boolean {
  if (attempt.sessionID !== mission.sessionID) return false;
  if (mission.missionID !== undefined) return attempt.missionID === mission.missionID;
  return attempt.missionID === undefined && attempt.ts >= mission.createdAt;
}

export function isDispatchAttempt(value: unknown): value is DispatchAttempt {
  return (
    isRecord(value) &&
    typeof value.callID === "string" &&
    (value.missionID === undefined || typeof value.missionID === "string") &&
    typeof value.sessionID === "string" &&
    typeof value.cellID === "string" &&
    (value.epicID === undefined || typeof value.epicID === "string") &&
    typeof value.agent === "string" &&
    (value.dispatchToken === undefined || typeof value.dispatchToken === "string") &&
    (value.workerSessionID === undefined || typeof value.workerSessionID === "string") &&
    (value.followup === undefined || typeof value.followup === "boolean") &&
    (value.revokedAt === undefined || typeof value.revokedAt === "string") &&
    (value.status === "pending" ||
      value.status === "succeeded" ||
      value.status === "failed" ||
      value.status === "aborted") &&
    typeof value.ts === "string"
  );
}

/** Stable attempt order: timestamp, then call id. */
export function compareAttempts(left: DispatchAttempt, right: DispatchAttempt): number {
  return left.ts === right.ts ? left.callID.localeCompare(right.callID) : left.ts.localeCompare(right.ts);
}

/**
 * Lists ledger entries, optionally restricted to one session and mission generation.
 *
 * Sorted by timestamp then call id so audits and recovery are deterministic.
 *
 * @deprecated The WorkUnit ledger (`swarmx_work_units`) owns dispatch state.
 * Kept as a read-only migration shim for the legacy KV import.
 */
export async function listAttempts(
  store: LegacyMissionStateStore,
  projectID: string,
  sessionID?: string,
  mission?: Pick<MissionState, "missionID" | "createdAt" | "sessionID">,
): Promise<DispatchAttempt[]> {
  const entries = await scanAll(store.storage, `${ATTEMPT_KEY_PREFIX}${projectID}:`);
  return entries
    .map((entry) => entry.value)
    .filter(isDispatchAttempt)
    .filter((attempt) => sessionID === undefined || attempt.sessionID === sessionID)
    .filter((attempt) => mission === undefined || attemptBelongsToMission(attempt, mission))
    .sort(compareAttempts);
}

function statusFromAttempt(attempt: DispatchAttempt): MissionCellStatus {
  switch (attempt.status) {
    case "succeeded":
      return "completed";
    case "failed":
      return "failed";
    case "pending":
      return "in_progress";
    case "aborted":
      return "pending";
  }
}

/**
 * Projects the mission cells known to the plugin.
 *
 * Sources are merged deterministically: an explicit Hive snapshot wins, then
 * the ledger, then the assignment documents and the mission counters. Cells are
 * sorted by id so audits and compaction text are stable.
 */
export function selectCells(input: MissionCellSelectorInput = {}): MissionCellSnapshot[] {
  const { state, attempts = [], assignments = {}, cells = [] } = input;
  const countsByCell = state?.counts.attemptsByCell ?? {};
  const snapshotById = new Map(cells.map((cell) => [cell.id, cell]));
  const attemptsByCell = new Map<string, DispatchAttempt[]>();
  for (const attempt of [...attempts].sort(compareAttempts)) {
    const bucket = attemptsByCell.get(attempt.cellID);
    if (bucket === undefined) attemptsByCell.set(attempt.cellID, [attempt]);
    else bucket.push(attempt);
  }

  const ids = new Set<string>([
    ...Object.keys(countsByCell),
    ...Object.keys(assignments),
    ...attemptsByCell.keys(),
    ...snapshotById.keys(),
  ]);

  const projected: MissionCellSnapshot[] = [];
  for (const id of ids) {
    if (id.length === 0) continue;
    const snapshot = snapshotById.get(id);
    const cellAttempts = attemptsByCell.get(id) ?? [];
    const last = cellAttempts.at(-1);
    const status = snapshot?.status ?? (last === undefined ? undefined : statusFromAttempt(last));
    const agent = snapshot?.agent ?? assignments[id] ?? last?.agent;
    projected.push({
      id,
      ...(snapshot?.title === undefined ? {} : { title: snapshot.title }),
      ...(status === undefined ? {} : { status }),
      ...(agent === undefined ? {} : { agent }),
      attempts: Math.max(snapshot?.attempts ?? 0, countsByCell[id] ?? 0, cellAttempts.length),
      ...(snapshot?.dependsOn === undefined ? {} : { dependsOn: snapshot.dependsOn }),
      ...(snapshot?.epicID === undefined ? {} : { epicID: snapshot.epicID }),
    });
  }
  return projected.sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * Ready cells: `pending`/`open`, and every `dependsOn` id already `completed`.
 *
 * `blocked`, `in_progress`, `failed` and `completed` cells are never ready.
 */
export function selectReadyCells(cells: readonly MissionCellSnapshot[]): MissionCellSnapshot[] {
  const completed = new Set(
    cells.filter((cell) => cell.status === "completed").map((cell) => cell.id),
  );
  return cells
    .filter((cell) => {
      const status = cell.status ?? "pending";
      if (status !== "pending" && status !== "open") return false;
      return (cell.dependsOn ?? []).every((dependency) => completed.has(dependency));
    })
    .sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * `pending` ledger entries: attempts reserved by `execute.before` that no
 * `execute.after` settled (recoverable orphans). Sorted deterministically.
 *
 * @deprecated WorkUnit owns live attempt state; orphan detection now reads the
 * unit ledger (`selectMissionOrphanCandidates`). Migration shim only.
 */
export function selectPendingOrphans(attempts: readonly DispatchAttempt[]): DispatchAttempt[] {
  return attempts
    .filter((attempt) => attempt.status === "pending")
    .sort(compareAttempts);
}

/**
 * Terminal Hive statuses for consolidation detection.
 *
 * Hive closes cells as `closed`; `completed`/`done` are accepted so an
 * externally synced snapshot is not treated as in-flight.
 */
export function isConsolidationCellFinished(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return normalized === "closed" || normalized === "completed" || normalized === "done";
}
