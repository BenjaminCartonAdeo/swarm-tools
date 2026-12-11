/**
 * swarm_complete — durable deferred resolution
 *
 * Marks the `deferred:<bead_id>` entry resolved so a coordinator awaiting the
 * worker's completion stops polling. Optional and non-fatal: a missing table,
 * a missing entry or an unavailable database only logs, it never fails the
 * completion.
 */
import { getSwarmMailLibSQL } from "swarm-mail";

/** Outcome of the optional deferred-resolution step. */
export interface DeferredResolution {
  /** True when an unresolved deferred entry was found and marked resolved. */
  resolved: boolean;
  /** Populated when resolution threw (reported, never fatal). */
  error?: string;
}

/**
 * Resolve the durable deferred keyed by bead ID, if it exists.
 *
 * @param projectKey - project path owning the swarm-mail database
 * @param beadId - bead whose completion is being signalled
 * @param summary - completion summary stored as the deferred value
 */
export async function resolveCompletionDeferred(params: {
  projectKey: string;
  beadId: string;
  summary: string;
}): Promise<DeferredResolution> {
  const { projectKey, beadId, summary } = params;
  let resolved = false;

  try {
    const swarmMail = await getSwarmMailLibSQL(projectKey);
    const db = await swarmMail.getDatabase();

    // Resolve deferred keyed by bead_id when the optional table exists.
    const deferredUrl = `deferred:${beadId}`;
    const tableResult = await db.query<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'deferred'`,
      [],
    );

    if (tableResult.rows.length > 0) {
      const checkResult = await db.query<{ url: string; resolved: number }>(
        `SELECT url, resolved FROM deferred WHERE url = ? AND resolved = 0`,
        [deferredUrl],
      );

      if (checkResult.rows.length > 0) {
        await db.query(
          `UPDATE deferred SET resolved = 1, value = ? WHERE url = ? AND resolved = 0`,
          [JSON.stringify({ completed: true, summary }), deferredUrl],
        );
        resolved = true;
      } else {
        console.info(
          `[swarm_complete] No deferred found for ${beadId} - task may not be part of active swarm`,
        );
      }
    }
  } catch (error) {
    // Non-fatal - deferred resolution is optional for backward compatibility
    const deferredError = error instanceof Error ? error.message : String(error);
    console.warn(
      `[swarm_complete] Failed to resolve deferred (non-fatal): ${deferredError}`,
    );
    return { resolved, error: deferredError };
  }

  return { resolved };
}
