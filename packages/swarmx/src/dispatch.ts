/**
 * Dispatch gates for the V2 `subagent` tool.
 *
 * The gate is deliberately strict — there is no heuristic fallback:
 *
 *   - outside an active WorkUnit mission (or for any other tool, or on a
 *     runtime without WorkUnit) both hooks are no-ops — there is no KV branch;
 *   - the prompt must carry exactly one cell marker and a one-use dispatch token;
 *   - the target agent comes from `input.agent`, is resolved against
 *     `ctx.agent.list()` and must match the recorded cell assignment;
 *   - budget is charged by the WorkUnit reservation, exactly once per `Tool.CallID`.
 *
 * Refusal throws from `execute.before` (the only hook allowed to reject).
 * `settleAfter` never throws: a rejection there would corrupt the host call.
 */
import type { LegacyMissionStateStore } from "./state";
import type { WorkUnitRuntime } from "./workunit/ports";
import { getMission } from "./workunit/mission";
import { listUnits } from "./workunit/mission";
import { assertGate, DISPATCH_TOOL_NAME, loadGateContext } from "./workunit/gate";
import {
  classifyFailure,
  isIdleFailedEmptyResult,
  type FailureClass,
  type IdleFailureSemantics,
} from "./workunit/failure-class.js";
import { asRecord } from "./start/mission-cells";
import { logSwallowed } from "./log";
import { DispatchGateError } from "./types";

export { DISPATCH_TOOL_NAME, extractCellMarker } from "./workunit/gate";

/** `execute.before` payload (plus an optional explicit project override). */
export interface DispatchBeforeEvent {
  readonly tool: string;
  readonly sessionID: string;
  /** Calling agent from the V2 hook context; the target is `input.agent`. */
  readonly agent: string;
  readonly messageID?: string;
  /** `Tool.CallID`; the idempotency key of the ledger. */
  readonly id: string;
  readonly input?: unknown;
  readonly projectID?: string;
}

/** `execute.after` payload (`status` discriminates the outcome). */
export type DispatchAfterEvent = DispatchBeforeEvent &
  (
    | { readonly status: "completed"; readonly result: unknown }
    | { readonly status: "error"; readonly error: unknown }
  );

/** Canonicalizes a prompt for byte comparison — re-exported for the dispatch gate. */
export { normalizePrompt } from "./start/prompt";

/**
 * Gate evaluated before a `subagent` call executes.
 *
 * Returns immediately — no read of the prompt, no write — when the tool is not
 * the dispatch tool or when no mission is active for the session. Refusals are
 * thrown as {@link DispatchGateError}.
 */
export async function gateBefore(
  store: LegacyMissionStateStore,
  event: DispatchBeforeEvent,
  workUnit?: WorkUnitRuntime,
  onRefusal?: (error: DispatchGateError) => void,
): Promise<void> {
  // CLI-only runtimes carry no WorkUnit: no mission can be active, so no gate.
  if (workUnit === undefined) return;
  try {
    await gateBeforeWorkUnit(store, workUnit, event);
  } catch (error) {
    if (onRefusal !== undefined && error instanceof DispatchGateError) {
      try {
        onRefusal(error);
      } catch (callbackError) {
        try {
          logSwallowed("swarmx:dispatch:refusal-callback", callbackError, {
            session: event.sessionID,
            call: event.id,
          });
        } catch {
          // swarmx: intentional-swallow logging must not replace the gate refusal
        }
      }
    }
    throw error;
  }
}

async function gateBeforeWorkUnit(
  legacyStore: LegacyMissionStateStore,
  workUnit: WorkUnitRuntime,
  event: DispatchBeforeEvent,
): Promise<void> {
  const context = await loadGateContext(legacyStore, workUnit, event);
  if (context === null) return;
  await assertGate(context);
}

/**
 * Settles the WorkUnit reservation after a `subagent` call.
 *
 * Never throws (the V2 `execute.after` hook must not reject). Duplicate or
 * unknown calls are a no-op: only a `RESERVED` unit transitions.
 */
export async function settleAfter(
  store: LegacyMissionStateStore,
  event: DispatchAfterEvent,
  workUnit?: WorkUnitRuntime,
): Promise<void> {
  if (workUnit === undefined) return;
  await settleAfterWorkUnit(store, workUnit, event);
}

function childSessionID(result: unknown): string | undefined {
  const record = asRecord(result);
  if (record === null) return undefined;
  for (const key of ["sessionID", "sessionId", "session_id", "workerSessionID", "worker_session_id"]) {
    if (typeof record[key] === "string" && record[key].length > 0) return record[key];
  }
  return undefined;
}

export function failureReason(value: unknown): string {
  if (typeof value === "string" && value.trim().length > 0) return value.slice(0, 500);
  if (value instanceof Error) return value.message.slice(0, 500);
  const record = asRecord(value);
  if (record !== null) {
    for (const key of ["message", "error", "reason"]) {
      const candidate = record[key];
      if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.slice(0, 500);
    }
  }
  return "dispatch failed";
}

/** Dispatch keeps its historical stricter idle predicate (no bare outcome, no cause). */
const DISPATCH_IDLE_SEMANTICS: IdleFailureSemantics = {
  acceptBareOutcome: false,
  followCause: false,
  quotedKeys: false,
};

export function environmentName(source: unknown): string {
  const text = source instanceof Error ? source.message : typeof source === "string" ? source : JSON.stringify(source ?? "");
  const matchers: readonly [RegExp, string][] = [
    [/artifactory/i, "artifactory"],
    [/(?:jdk|java)[\s:_-]*21|maven/i, "maven-jdk21"],
    [/\bmcp\b/i, "mcp"],
    [/\bendpoint\b/i, "endpoint"],
  ];
  for (const [pattern, name] of matchers) if (pattern.test(text)) return name;
  return "environment";
}

type SettledUnit = Awaited<ReturnType<typeof listUnits>>[number];
type CoordinatorActor = { readonly kind: "coordinator"; readonly sessionId: string };

interface ResolvedSettlement {
  readonly actor: CoordinatorActor;
  readonly unit: SettledUnit;
}

async function resolveSettledUnit(
  legacyStore: LegacyMissionStateStore,
  workUnit: WorkUnitRuntime,
  event: DispatchAfterEvent,
): Promise<ResolvedSettlement | null> {
  if (event.tool !== DISPATCH_TOOL_NAME) return null;
  const projectID = event.projectID ?? legacyStore.projectID;
  if (projectID === undefined) return null;
  const mission = await workUnit.store.load(projectID, event.sessionID);
  if (mission?.missionID === undefined) return null;
  const nativeMission = await getMission(workUnit.db, projectID, event.sessionID);
  if (nativeMission === null || nativeMission.mission_id !== mission.missionID) return null;
  const unit = (await listUnits(workUnit.db, nativeMission.id)).find((candidate) => candidate.call_id === event.id);
  if (unit === undefined) return null;
  return { actor: { kind: "coordinator", sessionId: event.sessionID }, unit };
}

async function settleFailedUnit(
  workUnit: WorkUnitRuntime,
  event: DispatchAfterEvent,
  actor: CoordinatorActor,
  unit: SettledUnit,
): Promise<void> {
  const source = event.status === "error" ? event.error : event.result;
  const failureClass: FailureClass = classifyFailure(source);
  const reason = event.status === "error" ? failureReason(event.error) : "idle_outcome=failed: content is empty";
  if (failureClass === "environment_blocked") {
    await workUnit.commands.failEnvironmentBlocked(actor, {
      unitId: unit.id,
      fence: unit.fence,
      reason,
      environment: environmentName(source),
    });
    return;
  }
  await workUnit.commands.failTransient(actor, {
    unitId: unit.id,
    fence: unit.fence,
    failureClass,
    reason,
  });
}

async function bindWorkerSession(
  workUnit: WorkUnitRuntime,
  event: DispatchAfterEvent,
  actor: CoordinatorActor,
  unit: SettledUnit,
): Promise<void> {
  if (event.status !== "completed") return;
  const workerSessionId = childSessionID(event.result);
  if (workerSessionId === undefined || unit.worker_agent === null) return;
  await workUnit.commands.bindWorker(actor, {
    unitId: unit.id,
    unitFence: unit.fence,
    workerSessionId,
    workerAgent: unit.worker_agent,
  });
}

async function settleAfterWorkUnit(
  legacyStore: LegacyMissionStateStore,
  workUnit: WorkUnitRuntime,
  event: DispatchAfterEvent,
): Promise<void> {
  try {
    const resolved = await resolveSettledUnit(legacyStore, workUnit, event);
    if (resolved === null) return;
    const { actor, unit } = resolved;
    const failed =
      event.status === "error" ||
      isIdleFailedEmptyResult(event.status === "completed" ? event.result : undefined, DISPATCH_IDLE_SEMANTICS);
    if (failed && (unit.state === "RESERVED" || unit.state === "BOUND")) {
      await settleFailedUnit(workUnit, event, actor, unit);
      return;
    }
    if (unit.state !== "RESERVED") return;
    await bindWorkerSession(workUnit, event, actor, unit);
  } catch {
    // execute.after must never reject; a missing/contended WorkUnit leaves the reservation auditable. swarmx: intentional-swallow after-hook boundary
  }
}
