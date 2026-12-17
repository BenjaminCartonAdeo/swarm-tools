import type { MissionBudgetPolicy } from "../mission.js";
import type { Mission } from "../schema.js";
import { isRecord } from "../commands/json.js";

export function parsePolicy(mission: Mission): MissionBudgetPolicy {
  if (mission.budget_policy_json !== null) {
    try {
      const parsed: unknown = JSON.parse(mission.budget_policy_json);
      if (isMissionBudgetPolicy(parsed)) {
        return parsed;
      }
    } catch {
      // Older and partially migrated missions use the persisted budget limit below. swarmx: intentional-swallow fallback budget
    }
  }
  return { total: mission.budget_limit ?? 0, perCellIterations: 0, workerShare: null, version: 1 };
}

function isMissionBudgetPolicy(value: unknown): value is MissionBudgetPolicy {
  if (!isRecord(value)) return false;
  const workerShare = value.workerShare;
  const validWorkerShare = workerShare === null || (
    isRecord(workerShare)
    && typeof workerShare.agent === "string"
    && workerShare.agent.trim().length > 0
    && typeof workerShare.maxFraction === "number"
    && Number.isFinite(workerShare.maxFraction)
    && workerShare.maxFraction >= 0
    && workerShare.maxFraction <= 1
  );
  return value.version === 1
    && typeof value.total === "number"
    && Number.isFinite(value.total)
    && value.total >= 0
    && typeof value.perCellIterations === "number"
    && Number.isFinite(value.perCellIterations)
    && value.perCellIterations >= 0
    && validWorkerShare;
}
