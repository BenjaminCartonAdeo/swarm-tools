/**
 * Worker mutation capability check used by the permission hook.
 */
import { getMission, listUnits } from "../workunit/mission";
import type { DispatchAgentInfo, SwarmxRuntime } from "../types";

export type WorkerMutationDenial =
  | "mission_inactive"
  | "pending_completion"
  | "token_missing"
  | "revoked"
  | "not_owner"
  | "read_only_followup";

/** True while the worker's completion is submitted and awaiting review. */
export function isPendingCompletionState(unit: { readonly state: string }): boolean {
  return unit.state === "SUBMITTED" || unit.state === "IN_REVIEW";
}

export async function workerMutationDenial(
  runtime: SwarmxRuntime,
  sessionID: string,
  agentID: string | undefined,
): Promise<WorkerMutationDenial | undefined> {
  if (runtime.listAgents === undefined) return "token_missing";
  let caller: { readonly mode: string } | undefined;
  try {
    const listed = await runtime.listAgents();
    const agents: readonly DispatchAgentInfo[] = Array.isArray(listed)
      ? (listed as readonly DispatchAgentInfo[])
      : (listed as { readonly data: readonly DispatchAgentInfo[] }).data;
    caller = agents.find((agent: DispatchAgentInfo) => agent.id === agentID);
  } catch {
    return "token_missing";
  }
  if (caller === undefined) return "token_missing";
  if (caller.mode === "primary") return undefined;
  // Worker capabilities are WorkUnit-only: a CLI-only runtime never binds legacy KV attempts.
  const native = runtime.workUnit;
  if (
    native === undefined ||
    runtime.projectID === undefined ||
    runtime.resolveWorkerParentSession === undefined ||
    runtime.resolveWorkerCell === undefined
  ) {
    return "token_missing";
  }
  let parentSessionID: string | null | undefined;
  let marker;
  try {
    [parentSessionID, marker] = await Promise.all([
      runtime.resolveWorkerParentSession(sessionID),
      runtime.resolveWorkerCell(sessionID),
    ]);
  } catch {
    return "token_missing";
  }
  if (parentSessionID === null) return caller.mode !== "all" ? "token_missing" : undefined;
  if (parentSessionID === undefined) return "token_missing";
  let mission;
  try {
    mission = await native.store.load(runtime.projectID, parentSessionID);
  } catch {
    return "token_missing";
  }
  if (mission === undefined) return undefined;
  if (!mission.active) return marker !== undefined ? "mission_inactive" : undefined;
  if (marker?.dispatchToken === undefined || agentID === undefined) return "token_missing";
  let bindingStatus: "bound" | "already_bound" | "not_owner" | "revoked" | "inactive" | "token_missing";
  let followup: boolean;
  try {
    {
      const missionRow = await getMission(native.db, runtime.projectID, parentSessionID);
      if (missionRow === null || missionRow.mission_id !== mission.missionID) {
        bindingStatus = "inactive";
        followup = false;
      } else {
        const unit = (await listUnits(native.db, missionRow.id)).find((candidate) =>
          candidate.dispatch_token === marker?.dispatchToken &&
          candidate.cell_id === marker.cellID &&
          candidate.worker_agent === agentID,
        );
        if (unit === undefined) {
          bindingStatus = "token_missing";
          followup = false;
        } else if (unit.state === "BOUND") {
          bindingStatus = unit.worker_session === sessionID ? "already_bound" : "not_owner";
          followup = unit.budget_charge === 0;
        } else if (unit.state === "RESERVED") {
          const bound = await native.commands.bindWorker(
            { kind: "coordinator", sessionId: parentSessionID },
            { unitId: unit.id, unitFence: unit.fence, workerSessionId: sessionID, workerAgent: agentID },
          );
          bindingStatus = "bound";
          followup = bound.budget_charge === 0;
        } else if (isPendingCompletionState(unit) && unit.worker_session === sessionID) {
          // Native pending completion: authoritative without any legacy store.
          return "pending_completion";
        } else if (
          (unit.state === "CHANGES_REQUESTED" ||
            unit.state === "CANCELLED" ||
            unit.state === "FAILED") &&
          unit.worker_session === sessionID
        ) {
          // The completion is no longer pending: changes were requested or the
          // unit ended, so the worker may mutate files again.
          return undefined;
        } else {
          bindingStatus = unit.state === "REVOKED" ? "revoked" : "token_missing";
          followup = false;
        }
      }
    }
  } catch {
    return "token_missing";
  }
  if (bindingStatus === "not_owner") return "not_owner";
  if (bindingStatus === "revoked") return "revoked";
  if (bindingStatus === "inactive") return "mission_inactive";
  if (bindingStatus !== "bound" && bindingStatus !== "already_bound") return "token_missing";
  if (followup) return "read_only_followup";
  // Native SUBMITTED/IN_REVIEW denial above is authoritative; there is no
  // raw-KV pending-completion overlay.
  return undefined;
}
