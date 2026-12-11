/**
 * Legacy lifecycle cutover primitives: the read-only KV tombstone, the guarded
 * storage proxy and the project-lifecycle key scan.
 */
import {
  ASSIGNMENT_KEY_PREFIX,
  ATTEMPT_KEY_PREFIX,
  BUDGET_KEY_PREFIX,
  MISSION_KEY_PREFIX,
  type MissionStorageLike,
  scanAll,
} from "./storage";

/** Prefix of the KV tombstone written once the legacy lifecycle was imported. */
export const LEGACY_TOMBSTONE_PREFIX = "legacy-tombstone:";
/** Session marker of the project-wide tombstone. */
export const LEGACY_TOMBSTONE_PROJECT_SESSION = "*";

export function legacyTombstoneKey(projectID: string, sessionID: string): string {
  return `${LEGACY_TOMBSTONE_PREFIX}${projectID}:${sessionID}`;
}

/** Raised when a lifecycle write targets KV after the legacy import tombstone. */
export class LegacyLifecycleTombstonedError extends Error {
  readonly projectID: string;
  constructor(projectID: string) {
    super(`Legacy lifecycle state for project ${projectID} was imported; KV writes are read-only`);
    this.name = "LegacyLifecycleTombstonedError";
    this.projectID = projectID;
  }
}

/** Raised for any lifecycle write through the legacy KV store: WorkUnit owns writes. */
export class LegacyLifecycleReadOnlyError extends Error {
  readonly projectID: string;
  constructor(projectID: string) {
    super(`Legacy lifecycle state for project ${projectID} is a read-only fallback; WorkUnit owns lifecycle writes`);
    this.name = "LegacyLifecycleReadOnlyError";
    this.projectID = projectID;
  }
}

/** True when the project-wide (`*`) or the session tombstone exists. */
export async function isLegacyLifecycleTombstoned(
  storage: Pick<MissionStorageLike, "get">,
  projectID: string,
  sessionID: string | undefined,
): Promise<boolean> {
  const keys = [legacyTombstoneKey(projectID, LEGACY_TOMBSTONE_PROJECT_SESSION)];
  if (sessionID !== undefined) keys.push(legacyTombstoneKey(projectID, sessionID));
  for (const key of keys) {
    if ((await storage.get(key)) !== undefined) return true;
  }
  return false;
}

/** Refuses a legacy write when the project/session lifecycle is tombstoned. */
export async function assertLegacyLifecycleWritable(
  store: Pick<MissionStorageLike, "get">,
  projectID: string,
  sessionID: string | undefined,
): Promise<void> {
  if (await isLegacyLifecycleTombstoned(store, projectID, sessionID)) {
    throw new LegacyLifecycleTombstonedError(projectID);
  }
}

/** Plain-prefix lifecycle keys: `<prefix><project>:<session|id>` or `<prefix><project>`. */
const PLAIN_LIFECYCLE_PREFIXES = [
  { prefix: MISSION_KEY_PREFIX, sessionScoped: true },
  { prefix: BUDGET_KEY_PREFIX, sessionScoped: true },
  { prefix: ATTEMPT_KEY_PREFIX, sessionScoped: false },
  { prefix: ASSIGNMENT_KEY_PREFIX, sessionScoped: false },
  { prefix: "build-lock:", sessionScoped: false },
  { prefix: "cleanup-claim:", sessionScoped: false },
] as const;
/** URI-encoded lifecycle keys written by catalog.ts: `enc(prefix):enc(project):...`. */
const ENCODED_LIFECYCLE_PREFIXES = [
  { prefix: `${encodeURIComponent("pending-completion:")}:`, sessionScoped: false },
  { prefix: `${encodeURIComponent("review-receipt:")}:`, sessionScoped: true },
] as const;

/** Project/session targeted by a lifecycle key; `undefined` for non-lifecycle keys. */
export function lifecycleKeyScope(key: string): { projectID: string; sessionID?: string } | undefined {
  for (const { prefix, sessionScoped } of PLAIN_LIFECYCLE_PREFIXES) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    const cut = rest.indexOf(":");
    if (cut < 0) return { projectID: rest };
    const projectID = rest.slice(0, cut);
    return sessionScoped ? { projectID, sessionID: rest.slice(cut + 1) } : { projectID };
  }
  for (const { prefix, sessionScoped } of ENCODED_LIFECYCLE_PREFIXES) {
    if (!key.startsWith(prefix)) continue;
    const [project, session] = key.slice(prefix.length).split(":");
    const projectID = decodeURIComponent(project ?? "");
    return sessionScoped && session !== undefined
      ? { projectID, sessionID: decodeURIComponent(session) }
      : { projectID };
  }
  return undefined;
}

/**
 * Downgrade cleanup selection (read-only): every recognized lifecycle KV key of
 * `projectID`. `legacy-tombstone:` keys, other projects' keys and unrelated keys
 * are never returned. The locked downgrade consumer performs the removals.
 */
export async function listProjectLifecycleKeys(storage: MissionStorageLike, projectID: string): Promise<string[]> {
  const prefixes = [
    ...PLAIN_LIFECYCLE_PREFIXES.map(({ prefix }) => `${prefix}${projectID}`),
    ...ENCODED_LIFECYCLE_PREFIXES.map(({ prefix }) => `${prefix}${encodeURIComponent(projectID)}`),
  ];
  const keys = new Set<string>();
  for (const prefix of prefixes) {
    for (const entry of await scanAll(storage, prefix)) {
      if (entry.key.startsWith(LEGACY_TOMBSTONE_PREFIX)) continue;
      if (lifecycleKeyScope(entry.key)?.projectID === projectID) keys.add(entry.key);
    }
  }
  return [...keys].sort();
}

/**
 * Wraps plugin storage so every lifecycle `set`/`remove` is refused once the
 * project (or session) is tombstoned. Reads and scans pass through untouched.
 */
export function createTombstoneGuardedStorage<S extends MissionStorageLike>(storage: S): S {
  const guard = async (key: string): Promise<void> => {
    const scope = lifecycleKeyScope(key);
    if (scope !== undefined && (await isLegacyLifecycleTombstoned(storage, scope.projectID, scope.sessionID))) {
      throw new LegacyLifecycleTombstonedError(scope.projectID);
    }
  };
  return new Proxy(storage, {
    get(target, property, receiver) {
      if (property === "set") {
        return async (key: string, value: unknown) => {
          await guard(key);
          return target.set(key, value);
        };
      }
      if (property === "remove") {
        return async (key: string) => {
          await guard(key);
          return target.remove(key);
        };
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
