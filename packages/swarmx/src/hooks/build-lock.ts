/**
 * Build/test serialisation through the SQL-fenced WorkUnit lock.
 */
import { acquireWorkUnitLock, BUILD_LOCK_STALE_MS, buildLockName, releaseWorkUnitLock } from "../workunit/locks";
import { isProcessAlive as portIsProcessAlive } from "../workunit/ports";

export interface BuildLockGuards {
  acquire(sessionID: string, callID: string, command: string): Promise<boolean>;
  release(callID: string): Promise<boolean>;
}

/** Sessions seen alive by a lock holder in this process. */
const liveSessions = new Set<string>();

/** Contract D V3 exports isProcessAlive(sessionID); adapt the local pid-based port. */
function sessionIsAlive(sessionID: string): boolean {
  if (liveSessions.has(sessionID)) return true;
  if (/^\d+$/.test(sessionID)) return portIsProcessAlive(Number(sessionID));
  try {
    return (portIsProcessAlive as unknown as (sessionID: string) => boolean)(sessionID);
  } catch {
    return false;
  }
}

/**
 * CLI-only runtimes without WorkUnit do not serialise builds and never write
 * KV lock keys: acquire succeeds and release is a no-op.
 */
export function createBuildLockGuards(
  projectID: string,
  workUnit: () => { readonly db: Parameters<typeof acquireWorkUnitLock>[0] } | undefined,
): BuildLockGuards {
  const fences = new Map<string, number>();
  return {
    async acquire(sessionID, callID, _command) {
      const native = workUnit();
      if (native === undefined) return true;
      liveSessions.add(sessionID);
      const name = buildLockName(projectID);
      const acquire = () =>
        acquireWorkUnitLock(native.db, {
          name,
          token: callID,
          ownerSession: sessionID,
          now: Date.now(),
          staleAfterMs: BUILD_LOCK_STALE_MS,
        });
      let result = await acquire();
      if (!result.acquired) {
        // A lock whose owner session died must not block later builds forever.
        const held = await native.db.query<{ token: string; owner_session: string; fence: number }>(
          "SELECT token, owner_session, fence FROM swarmx_locks WHERE name = ?",
          [name],
        );
        const row = held.rows[0];
        if (row !== undefined && !sessionIsAlive(String(row.owner_session))) {
          await releaseWorkUnitLock(native.db, {
            name,
            token: String(row.token),
            fence: Number(row.fence),
          });
          result = await acquire();
        }
      }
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
