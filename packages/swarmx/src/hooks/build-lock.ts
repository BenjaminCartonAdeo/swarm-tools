/**
 * Build/test serialisation through the SQL-fenced WorkUnit lock.
 */
import { acquireWorkUnitLock, BUILD_LOCK_STALE_MS, buildLockName, releaseWorkUnitLock } from "../workunit/locks";

type WorkUnitDb = Parameters<typeof acquireWorkUnitLock>[0];

/** Minimal WorkUnit surface the build lock depends on. */
interface WorkUnitLockSource {
  readonly db: WorkUnitDb;
}

export interface BuildLockGuards {
  acquire(sessionID: string, callID: string, command: string): Promise<boolean>;
  release(callID: string): Promise<boolean>;
}

/**
 * CLI-only runtimes without WorkUnit do not serialise builds and never write
 * KV lock keys: acquire succeeds and release is a no-op.
 */
export function createBuildLockGuards(
  projectID: string,
  workUnit: () => WorkUnitLockSource | undefined,
): BuildLockGuards {
  const fences = new Map<string, number>();
  return {
    async acquire(sessionID, callID, _command) {
      const native = workUnit();
      if (native === undefined) return true;
      const result = await acquireWorkUnitLock(native.db, {
        name: buildLockName(projectID),
        token: callID,
        ownerSession: sessionID,
        now: Date.now(),
        staleAfterMs: BUILD_LOCK_STALE_MS,
      });
      if (result.acquired) fences.set(callID, result.fence);
      return result.acquired;
    },
    async release(callID) {
      const native = workUnit();
      if (native === undefined) return false;
      const fence = fences.get(callID);
      if (fence === undefined) return false;
      fences.delete(callID);
      return releaseWorkUnitLock(native.db, { name: buildLockName(projectID), token: callID, fence });
    },
  };
}
