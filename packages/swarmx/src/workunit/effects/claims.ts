import { randomUUID } from "node:crypto";
import type { DatabaseAdapter } from "swarm-mail";
import type { WorkUnitEffect } from "../schema.js";
import { EffectClaimConflictError, EffectNotFoundError } from "./errors.js";
import {
  effectFromRow,
  isRecord,
  serialize,
  type ClaimEffectInput,
  type RecordEffectResultInput,
  type RecoverStaleEffectsInput,
} from "./shared.js";

const PROJECT_SCOPE_SQL = ` AND EXISTS (SELECT 1 FROM swarmx_work_units pu
  WHERE pu.id = swarmx_effects.unit_id AND pu.project = ?)`;

export async function claimEffect(
  db: DatabaseAdapter,
  input: ClaimEffectInput,
): Promise<{ claimToken: string; effect: WorkUnitEffect } | null> {
  const claimToken = randomUUID();
  const claimedAt = Date.now();
  const result = await db.query(
    `UPDATE swarmx_effects
     SET state = 'in_flight', attempt = attempt + 1, claim_token = ?, host_instance_id = ?,
         claimed_hostname = ?, claimed_by_pid = ?, claimed_at = ?, result_json = NULL,
         error_json = NULL, updated_at = ?
     WHERE effect_id = ? AND unit_id = ? AND unit_fence = ? AND state IN ('pending', 'unknown')
       AND EXISTS (
         SELECT 1 FROM swarmx_work_units
         WHERE swarmx_work_units.id = swarmx_effects.unit_id
           AND swarmx_work_units.state = ? AND swarmx_work_units.fence = ?
       )
     RETURNING *`,
    [
      claimToken,
      input.hostInstanceId,
      input.hostname,
      input.pid,
      claimedAt,
      claimedAt,
      input.effectId,
      input.unitId,
      input.unitFence,
      input.expectedUnitState,
      input.unitFence,
    ],
  );
  const effect = effectFromRow(result.rows[0]);
  return effect === null ? null : { claimToken, effect };
}

export async function recordEffectResult(
  db: DatabaseAdapter,
  input: RecordEffectResultInput,
): Promise<WorkUnitEffect> {
  const now = Date.now();
  const result = await db.query(
    `UPDATE swarmx_effects
     SET state = ?, result_json = ?, error_json = ?, claim_token = NULL, host_instance_id = NULL,
         claimed_hostname = NULL, claimed_by_pid = NULL, claimed_at = NULL, updated_at = ?
     WHERE effect_id = ? AND state = 'in_flight' AND claim_token = ?
     RETURNING *`,
    [input.state, serialize(input.result), serialize(input.error), now, input.effectId, input.claimToken],
  );
  const effect = effectFromRow(result.rows[0]);
  if (effect !== null) return effect;

  const existing = await db.query("SELECT effect_id FROM swarmx_effects WHERE effect_id = ?", [input.effectId]);
  if (!isRecord(existing.rows[0])) throw new EffectNotFoundError(input.effectId);
  throw new EffectClaimConflictError(input.effectId);
}

export async function recoverStaleEffects(
  db: DatabaseAdapter,
  input: RecoverStaleEffectsInput,
): Promise<{ recovered: number; foreignHostCandidates: string[]; recoveredEffects: string[] }> {
  const scoped = input.project !== undefined;
  const result = await db.query(
    `SELECT effect_id, claim_token, claimed_by_pid, host_instance_id, claimed_hostname
     FROM swarmx_effects WHERE state = 'in_flight'${scoped ? PROJECT_SCOPE_SQL : ""} ORDER BY effect_id`,
    scoped ? [input.project] : [],
  );
  const recoveredEffects: string[] = [];
  const foreignHostCandidates: string[] = [];

  for (const candidate of result.rows) {
    if (!isRecord(candidate) || typeof candidate.effect_id !== "string") continue;
    const effectId = candidate.effect_id;
    const sameHost = candidate.host_instance_id === input.hostInstanceId
      && candidate.claimed_hostname === input.hostname;
    if (!sameHost) {
      foreignHostCandidates.push(effectId);
      continue;
    }

    const pid = candidate.claimed_by_pid;
    const claimToken = candidate.claim_token;
    if (typeof pid !== "number" || typeof claimToken !== "string" || input.isProcessAlive(pid)) continue;

    const recovery = await db.query(
      `UPDATE swarmx_effects
       SET state = 'unknown', claim_token = NULL, host_instance_id = NULL, claimed_hostname = NULL,
           claimed_by_pid = NULL, claimed_at = NULL, updated_at = ?
       WHERE effect_id = ? AND state = 'in_flight' AND claim_token = ?
         AND host_instance_id = ? AND claimed_hostname = ? AND claimed_by_pid = ?
       RETURNING effect_id`,
      [Date.now(), effectId, claimToken, input.hostInstanceId, input.hostname, pid],
    );
    if (recovery.rows.length > 0) recoveredEffects.push(effectId);
  }

  return { recovered: recoveredEffects.length, foreignHostCandidates, recoveredEffects };
}

/**
 * Explicit operator recovery of one in-flight effect: a CAS on the observed claim
 * token that marks it `unknown` and clears claim metadata. Never kills a process.
 * Missing (or out-of-project) effects raise `EffectNotFoundError`; any other
 * mismatch (token changed, not in flight) raises `EffectClaimConflictError`.
 */
export async function recoverEffectClaim(
  db: DatabaseAdapter,
  input: { effectId: string; expectedClaimToken: string; project?: string },
): Promise<WorkUnitEffect> {
  const scoped = input.project !== undefined;
  const scopeArgs = scoped ? [input.project] : [];
  const result = await db.query(
    `UPDATE swarmx_effects
     SET state = 'unknown', claim_token = NULL, host_instance_id = NULL, claimed_hostname = NULL,
         claimed_by_pid = NULL, claimed_at = NULL, updated_at = ?
     WHERE effect_id = ? AND state = 'in_flight' AND claim_token = ?${scoped ? PROJECT_SCOPE_SQL : ""}
     RETURNING *`,
    [Date.now(), input.effectId, input.expectedClaimToken, ...scopeArgs],
  );
  const effect = effectFromRow(result.rows[0]);
  if (effect !== null) return effect;
  const existing = await db.query(
    `SELECT effect_id FROM swarmx_effects WHERE effect_id = ?${scoped ? PROJECT_SCOPE_SQL : ""}`,
    [input.effectId, ...scopeArgs],
  );
  if (!isRecord(existing.rows[0])) throw new EffectNotFoundError(input.effectId);
  throw new EffectClaimConflictError(input.effectId);
}

/** Reads the current claim token of an effect (operator recovery observes it before the CAS). */
export async function readEffectClaimToken(
  db: DatabaseAdapter,
  effectId: string,
  project?: string,
): Promise<string | null | undefined> {
  const scoped = project !== undefined;
  const result = await db.query(
    `SELECT claim_token FROM swarmx_effects WHERE effect_id = ?${scoped ? PROJECT_SCOPE_SQL : ""}`,
    scoped ? [effectId, project] : [effectId],
  );
  const row = result.rows[0];
  if (!isRecord(row)) return undefined;
  return typeof row.claim_token === "string" ? row.claim_token : null;
}
