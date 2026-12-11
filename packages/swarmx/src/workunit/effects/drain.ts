import type { DatabaseAdapter } from "swarm-mail";
import type { WorkUnit, WorkUnitEffect } from "../schema.js";
import { getWorkUnit } from "../store.js";
import { runWorkUnitEffect } from "./runner.js";
import {
  effectFromRow,
  getMission,
  type EffectHostIdentity,
  type WorkUnitEffectPorts,
} from "./shared.js";

function optionalRank(kind: string): [number, number] {
  if (kind === "consolidate") return [0, 0];
  if (kind.startsWith("followup:")) return [1, Number(kind.slice("followup:".length))];
  if (kind === "hive_start") return [2, 0];
  return [3, 0];
}

export async function listEffects(db: DatabaseAdapter, unitId: string): Promise<WorkUnitEffect[]> {
  const result = await db.query("SELECT * FROM swarmx_effects WHERE unit_id = ? ORDER BY effect_id", [unitId]);
  return result.rows.map(effectFromRow).filter((effect): effect is WorkUnitEffect => effect !== null);
}

export async function drainWorkUnitEffects(
  db: DatabaseAdapter,
  input: { unitId: string; host: EffectHostIdentity; ports: WorkUnitEffectPorts },
): Promise<{ unit: WorkUnit; effects: WorkUnitEffect[] }> {
  const unit = await getWorkUnit(db, input.unitId);
  if (unit === null) throw new Error(`WorkUnit ${input.unitId} was not found`);
  const mission = await getMission(db, unit.mission_pk);
  if (mission === null) throw new Error(`Mission ${unit.mission_pk} was not found`);

  const effects = await listEffects(db, unit.id);
  const mandatory = effects.filter((effect) => Boolean(effect.mandatory)).sort((a, b) => a.kind.localeCompare(b.kind));
  const optional = effects
    .filter((effect) => !effect.mandatory)
    .sort((a, b) => {
      const [ra, na] = optionalRank(a.kind);
      const [rb, nb] = optionalRank(b.kind);
      return ra - rb || na - nb;
    });

  let mandatoryOk = true;
  for (const effect of mandatory) {
    const ran = await runWorkUnitEffect(db, { effectId: effect.effect_id, host: input.host, ports: input.ports });
    if (ran.state !== "succeeded") {
      mandatoryOk = false;
      break;
    }
  }
  if (mandatoryOk) {
    for (const effect of optional) {
      await runWorkUnitEffect(db, { effectId: effect.effect_id, host: input.host, ports: input.ports });
    }
  }

  return { unit: (await getWorkUnit(db, unit.id)) ?? unit, effects: await listEffects(db, unit.id) };
}
