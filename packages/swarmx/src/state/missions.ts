/**
 * Mission document persistence: validation, creation, budget rules and the
 * project/mission key listing over plugin storage.
 */
import { randomUUID } from "node:crypto";
import type {
  ConsolidationState,
  ConsolidationStatus,
  DispatchAgentLister,
  IsoTimestamp,
  MissionBudget,
  MissionCounts,
  MissionMode,
  MissionState,
  MissionSummary,
  RetryCauseRecord,
} from "../types";
import {
  isRecord,
  MISSION_KEY_PREFIX,
  missionKey,
  scanAll,
  type MissionStorageLike,
} from "./storage";
import { assertLegacyLifecycleWritable, LegacyLifecycleReadOnlyError } from "./tombstone";

/** Default ceiling for the `swarm-worker` share of spawns. */
export const DEFAULT_WORKER_SHARE = 0.2;

export interface MissionStateStoreOptions {
  /** Project bound at creation (dispatch hooks fall back to it). */
  readonly projectID?: string;
  /** Roster reader used by the dispatch gate. Defaults to an empty roster. */
  readonly listAgents?: DispatchAgentLister;
  /** Clock override (tests). Defaults to `Date#toISOString`. */
  readonly now?: () => IsoTimestamp;
}

/** Core load/save/list boundary for mission documents, backend-agnostic. */
export interface MissionStore {
  load(projectID: string, sessionID: string): Promise<MissionState | undefined>;
  save(state: MissionState): Promise<void>;
  list(): Promise<MissionState[]>;
}

/** Legacy KV mission store: the core contract plus ledger access over plugin storage. */
export interface LegacyMissionStateStore extends MissionStore {
  /** Underlying plugin storage, used by the ledger helpers. */
  readonly storage: MissionStorageLike;
  /** Project bound at creation (dispatch gates), when provided. */
  readonly projectID?: string;
  /** Roster reader bound at creation (dispatch gates). */
  readonly listAgents: DispatchAgentLister;
  /** Clock bound at creation. */
  readonly now: () => IsoTimestamp;
}

const EMPTY_ROSTER: DispatchAgentLister = async () => [];

function isMissionBudget(value: unknown): value is MissionBudget {
  return (
    isRecord(value) &&
    typeof value.maxSpawns === "number" &&
    typeof value.maxIterations === "number" &&
    (value.workerShare === undefined || typeof value.workerShare === "number")
  );
}

function isMissionCounts(value: unknown): value is MissionCounts {
  return (
    isRecord(value) &&
    typeof value.spawns === "number" &&
    typeof value.cells === "number" &&
    typeof value.workerSpawns === "number" &&
    isRecord(value.attemptsByCell)
  );
}

const CONSOLIDATION_STATUSES: readonly ConsolidationStatus[] = [
  "pending",
  "ready",
  "dispatched",
  "completed",
];

/** Non-empty trimmed string: ids are never blank once persisted. */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isConsolidationState(value: unknown): value is ConsolidationState {
  return (
    isRecord(value) &&
    isNonEmptyString(value.epicID) &&
    isNonEmptyString(value.cellID) &&
    CONSOLIDATION_STATUSES.includes(value.status as ConsolidationStatus) &&
    (value.prompt === undefined || typeof value.prompt === "string") &&
    typeof value.createdAt === "number" &&
    Number.isFinite(value.createdAt)
  );
}

function isRetryCauseRecord(value: unknown): value is RetryCauseRecord {
  return (
    isRecord(value) &&
    (value.failureReason === undefined || typeof value.failureReason === "string") &&
    (value.failedCommand === undefined || typeof value.failedCommand === "string") &&
    (value.errorExcerpt === undefined || typeof value.errorExcerpt === "string") &&
    typeof value.cellID === "string" &&
    typeof value.epicID === "string" &&
    typeof value.attempt === "number" &&
    typeof value.ts === "string"
  );
}

/** Structural check of a persisted mission document. */
export function isMissionState(value: unknown): value is MissionState {
  return (
    isRecord(value) &&
    (value.missionID === undefined || typeof value.missionID === "string") &&
    typeof value.projectID === "string" &&
    typeof value.sessionID === "string" &&
    typeof value.active === "boolean" &&
    (value.mode === "audit" || value.mode === "dev") &&
    isMissionBudget(value.budget) &&
    isMissionCounts(value.counts) &&
    (value.retryCauses === undefined ||
      (Array.isArray(value.retryCauses) && value.retryCauses.every(isRetryCauseRecord))) &&
    (value.consolidation === undefined || isConsolidationState(value.consolidation)) &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string"
  );
}

function emptyCounts(): MissionCounts {
  return { spawns: 0, cells: 0, attemptsByCell: {}, workerSpawns: 0 };
}

function cloneCounts(counts: MissionCounts): MissionCounts {
  return {
    spawns: counts.spawns,
    cells: counts.cells,
    attemptsByCell: { ...counts.attemptsByCell },
    workerSpawns: counts.workerSpawns,
  };
}

/**
 * Validates and normalizes a budget: integer ceilings, `workerShare` in [0, 1]
 * with a 0.2 default.
 *
 * @throws Error when a ceiling is negative/non-finite.
 */
export function normalizeBudget(budget: MissionBudget): MissionBudget {
  const maxSpawns = Math.floor(budget.maxSpawns);
  const maxIterations = Math.floor(budget.maxIterations);
  const workerShare = budget.workerShare ?? DEFAULT_WORKER_SHARE;
  if (!Number.isFinite(budget.maxSpawns) || maxSpawns < 0) {
    throw new Error("swarmx: maxSpawns must be a non-negative number");
  }
  if (!Number.isFinite(budget.maxIterations) || maxIterations < 0) {
    throw new Error("swarmx: maxIterations must be a non-negative number");
  }
  if (!Number.isFinite(workerShare) || workerShare < 0 || workerShare > 1) {
    throw new Error("swarmx: workerShare must be between 0 and 1");
  }
  return { maxSpawns, maxIterations, workerShare };
}

/**
 * Creates a fresh, active mission document.
 *
 * @param input - identity, mode, normalized budget and optional clock override.
 */
export function createMissionState(input: {
  projectID: string;
  sessionID: string;
  mode?: MissionMode;
  budget: MissionBudget;
  now?: IsoTimestamp;
}): MissionState {
  const ts = input.now ?? new Date().toISOString();
  return {
    missionID: randomUUID(),
    projectID: input.projectID,
    sessionID: input.sessionID,
    active: true,
    mode: input.mode ?? "dev",
    budget: normalizeBudget(input.budget),
    counts: emptyCounts(),
    createdAt: ts,
    updatedAt: ts,
  };
}

/**
 * Creates the persistent store over `ctx.storage`.
 *
 * @param storage - plugin-scoped storage (`get/set/remove/scan`).
 * @param options - bound project, roster reader, clock and orphan grace.
 */
export function createMissionStateStore(
  storage: MissionStorageLike,
  options: MissionStateStoreOptions = {},
): LegacyMissionStateStore {
  const store: LegacyMissionStateStore = {
    storage,
    projectID: options.projectID,
    listAgents: options.listAgents ?? EMPTY_ROSTER,
    now: options.now ?? (() => new Date().toISOString()),
    // Read-only fallback: never repairs orphans or counters on load.
    load: (projectID, sessionID) => readMission(store, projectID, sessionID),
    async save(state) {
      await assertLegacyLifecycleWritable(store.storage, state.projectID, state.sessionID);
      throw new LegacyLifecycleReadOnlyError(state.projectID);
    },
    async list() {
      const entries = await scanAll(storage, MISSION_KEY_PREFIX);
      return entries
        .map((entry) => entry.value)
        .filter(isMissionState)
        .sort((left, right) =>
          left.createdAt === right.createdAt
            ? missionKey(left.projectID, left.sessionID).localeCompare(
                missionKey(right.projectID, right.sessionID),
              )
            : left.createdAt.localeCompare(right.createdAt),
        );
    },
  };
  return store;
}

/** Reads a mission without running orphan recovery. */
export async function readMission(
  store: LegacyMissionStateStore,
  projectID: string,
  sessionID: string,
): Promise<MissionState | undefined> {
  const raw = await store.storage.get(missionKey(projectID, sessionID));
  return isMissionState(raw) ? raw : undefined;
}

/** Mission facts derived from one mission document; `undefined` when absent. */
export function selectMissionSummary(state: MissionState | undefined): MissionSummary | undefined {
  if (state === undefined) return undefined;
  const usedIterations = Object.values(state.counts.attemptsByCell);
  const mostUsed = usedIterations.length === 0 ? 0 : Math.max(...usedIterations);
  return {
    active: state.active,
    mode: state.mode,
    budget: { ...state.budget },
    counts: cloneCounts(state.counts),
    remainingSpawns: Math.max(0, state.budget.maxSpawns - state.counts.spawns),
    remainingIterations: Math.max(0, state.budget.maxIterations - mostUsed),
    workerShare: state.budget.workerShare ?? DEFAULT_WORKER_SHARE,
  };
}
