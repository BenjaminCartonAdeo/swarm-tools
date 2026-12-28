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
import { classifyFailure, type FailureClass } from "./workunit/failure-class.js";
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

function failureReason(value: unknown): string {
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

function hasIdleFailure(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (typeof value === "string") {
    return /idle_outcome\s*[:=]\s*["']?failed/i.test(value) && /["']?content["']?\s*[:=]\s*\[\s*\]/i.test(value);
  }
  const record = asRecord(value);
  if (record === null) return false;
  const idle = record.idle_outcome ?? record.idleOutcome;
  const idleFailed =
    idle === "failed" ||
    ((record.type === "idle_outcome" || record.kind === "idle_outcome") && record.outcome === "failed");
  if (idleFailed) {
    const content = record.content;
    if (Array.isArray(content) && content.length === 0) return true;
    if (typeof content === "string" && content.trim().length === 0) return true;
  }
  for (const key of ["result", "error", "data", "payload", "event"]) {
    if (key in record && hasIdleFailure(record[key], depth + 1)) return true;
  }
  return false;
}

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

async function settleAfterWorkUnit(
  legacyStore: LegacyMissionStateStore,
  workUnit: WorkUnitRuntime,
  event: DispatchAfterEvent,
): Promise<void> {
  try {
    if (event.tool !== DISPATCH_TOOL_NAME) return;
    const projectID = event.projectID ?? legacyStore.projectID;
    if (projectID === undefined) return;
    const mission = await workUnit.store.load(projectID, event.sessionID);
    if (mission?.missionID === undefined) return;
    const nativeMission = await getMission(workUnit.db, projectID, event.sessionID);
    if (nativeMission === null || nativeMission.mission_id !== mission.missionID) return;
    const unit = (await listUnits(workUnit.db, nativeMission.id)).find((candidate) => candidate.call_id === event.id);
    if (unit === undefined) return;
    const actor = { kind: "coordinator" as const, sessionId: event.sessionID };
    const failed = event.status === "error" || hasIdleFailure(event.status === "completed" ? event.result : undefined);
    if (failed && (unit.state === "RESERVED" || unit.state === "BOUND")) {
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
      } else {
        await workUnit.commands.failTransient(actor, {
          unitId: unit.id,
          fence: unit.fence,
          failureClass,
          reason,
        });
      }
      return;
    }
    if (unit.state !== "RESERVED") return;
    if (event.status === "error") return;
    const workerSessionId = childSessionID(event.result);
    if (workerSessionId === undefined || unit.worker_agent === null) return;
    await workUnit.commands.bindWorker(actor, {
      unitId: unit.id,
      unitFence: unit.fence,
      workerSessionId,
      workerAgent: unit.worker_agent,
    });
  } catch {
    // execute.after must never reject; a missing/contended WorkUnit leaves the reservation auditable. swarmx: intentional-swallow after-hook boundary
  }
}
