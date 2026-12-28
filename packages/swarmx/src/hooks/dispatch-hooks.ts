/**
 * `execute.before` / `execute.after` hook bodies: build-lock serialisation,
 * environment prerequisite gate and the dispatch ledger gate/settlement.
 */
import { redact } from "../cli/redact";
import {
  DISPATCH_TOOL_NAME,
  gateBefore,
  settleAfter,
  type DispatchAfterEvent,
  type DispatchBeforeEvent,
} from "../dispatch";
import { logSwallowed } from "../log";
import { emitDecision } from "../session-events";
import {
  detectProfile,
  environmentNextActionText,
  environmentNextActions,
  realPreflightPorts,
  runEnvironmentPreflight,
  type PreflightCheck,
  type PreflightPorts,
} from "../start/preflight";
import type { LegacyMissionStateStore } from "../state";
import { DispatchGateError, type GateReason, type SwarmxRuntime } from "../types";
import type { BuildLockGuards } from "./build-lock";
import { isBuildOrTestCommand } from "./shell-command";

export interface DispatchHooks {
  before(event: DispatchBeforeEvent): Promise<void>;
  after(event: DispatchAfterEvent): Promise<void>;
}

/** Environment gate cache TTL: a green/red snapshot is reused for 30 seconds. */
export const ENVIRONMENT_CACHE_TTL_MS = 30_000;

export interface DispatchHookOptions {
  /** Injected preflight ports (tests); production uses the real read-only ports. */
  preflightPorts?: PreflightPorts;
  /** Epoch-ms clock override (tests). */
  now?: () => number;
}

interface CacheEntry {
  readonly expiresAt: number;
  readonly checks: PreflightCheck[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function agentOf(event: DispatchBeforeEvent): unknown {
  return isRecord(event.input) && "agent" in event.input ? event.input.agent : undefined;
}

function shellCommandOf(event: DispatchBeforeEvent): string | undefined {
  if (event.tool !== "shell" || !isRecord(event.input)) return undefined;
  const command = event.input.command;
  return typeof command === "string" ? command : undefined;
}

function sourceText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return `${value.name} ${value.message}`;
  try {
    return JSON.stringify(value ?? "");
  } catch {
    return "";
  }
}

/** True when a dispatch failed with 401/403 (auth) or a look-alike error payload. */
function isAuthFailure(event: DispatchAfterEvent): boolean {
  if (event.tool !== DISPATCH_TOOL_NAME) return false;
  const source = event.status === "error" ? event.error : event.result;
  const text = sourceText(source);
  const idleFailed = /["']?(?:idle_outcome|idleOutcome)["']?\s*[:=]\s*["']?failed/i.test(text);
  if (event.status !== "error" && !idleFailed) return false;
  return /\b(?:401|403)\b|\b(?:unauthorized|forbidden)\b/i.test(text);
}

export function createDispatchHooks(
  store: LegacyMissionStateStore,
  runtime: SwarmxRuntime,
  guards: BuildLockGuards,
  setActiveSession: (sessionID: string) => void,
  options: DispatchHookOptions = {},
): DispatchHooks {
  const now = options.now ?? (() => Date.now());
  const cache = new Map<string, CacheEntry>();
  const ports = options.preflightPorts ?? realPreflightPorts();

  function invalidateProject(projectID: string | undefined): void {
    if (projectID === undefined) return;
    const prefix = `${projectID}|`;
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  }

  function readEnvironmentCache(key: string, at: number): PreflightCheck[] | undefined {
    const cached = cache.get(key);
    return cached !== undefined && cached.expiresAt > at ? cached.checks : undefined;
  }

  function writeEnvironmentCache(key: string, checks: PreflightCheck[], at: number): void {
    cache.set(key, { expiresAt: at + ENVIRONMENT_CACHE_TTL_MS, checks });
  }

  async function acquireShellBuildLock(event: DispatchBeforeEvent): Promise<void> {
    const command = shellCommandOf(event);
    if (command === undefined || !isBuildOrTestCommand(command)) return;
    const acquired = await guards.acquire(event.sessionID, event.id, command).catch(() => false);
    if (acquired) return;
    throw new Error(
      "another build/test is already running in this project; wait for it to finish before compiling again.",
    );
  }

  function buildEnvironmentRefusal(
    event: DispatchBeforeEvent,
    checks: readonly PreflightCheck[],
  ): DispatchGateError | undefined {
    const blocking = checks.filter((check) => !check.ok && check.severity === "block");
    if (blocking.length === 0) return undefined;
    const blockedNames = blocking.map((check) => check.name);
    const nextActions = environmentNextActions();
    const nextAction = environmentNextActionText(blockedNames);
    const redactedChecks = blocking.map((check) => ({
      name: check.name,
      severity: check.severity,
      detail: redact(check.detail),
    }));
    emitDecision(runtime.sessionEvents, {
      sessionID: event.sessionID,
      decisionType: "dispatch_refused",
      code: "environment_blocked",
      correlationId: event.id,
      payload: {
        reason_code: "environment_blocked",
        blocked: blockedNames,
        checks: redactedChecks,
        next_action: nextAction,
        next_actions: nextActions,
        message: redact(`environment blocked: ${blockedNames.join(", ")}`).slice(0, 500),
      },
    });
    return new DispatchGateError(
      "environment_blocked" as GateReason,
      undefined,
      `${redact(blockedNames.join(", "))} blocked dispatch — ${nextAction}`,
      { next_action: nextAction, next_actions: nextActions, blocked: redactedChecks },
    );
  }

  async function environmentGate(event: DispatchBeforeEvent): Promise<void> {
    if (event.tool !== DISPATCH_TOOL_NAME) return;
    const workUnit = runtime.workUnit;
    const projectID = event.projectID ?? store.projectID;
    const root = runtime.projectPath;
    if (
      workUnit === undefined ||
      projectID === undefined ||
      typeof root !== "string" ||
      root.length === 0
    ) {
      return;
    }
    const mission = await workUnit.store.load(projectID, event.sessionID).catch(() => null);
    if (mission?.missionID === undefined) return;

    const profile = detectProfile(root, ports);
    const fingerprint = ports.environmentFingerprint?.() ?? "";
    const key = `${projectID}|${profile}|${fingerprint}`;
    const current = now();
    let checks = readEnvironmentCache(key, current);
    if (checks === undefined) {
      checks = (await runEnvironmentPreflight(root, ports)).checks;
      writeEnvironmentCache(key, checks, current);
    }
    const refusal = buildEnvironmentRefusal(event, checks);
    if (refusal !== undefined) throw refusal;
  }

  return {
    async before(event) {
      setActiveSession(event.sessionID);
      await acquireShellBuildLock(event);
      await environmentGate(event);
      await gateBefore(store, event, runtime.workUnit, (error) => {
        const agent = agentOf(event);
        emitDecision(runtime.sessionEvents, {
          sessionID: event.sessionID,
          epicID: "",
          decisionType: "dispatch_refused",
          payload: {
            agent: typeof agent === "string" ? agent.slice(0, 100) : undefined,
            cell_id: error.cellID,
            reason_code: error.reason,
            message: redact(error.message.slice(0, 500)),
          },
        });
      });
    },

    async after(event) {
      if (event.tool === "shell") {
        await guards
          .release(event.id)
          .catch((error) => logSwallowed("swarmx:permission:release-build-lock", error, { call: event.id }));
      }
      if (isAuthFailure(event)) {
        invalidateProject(event.projectID ?? store.projectID);
      }
      const settled: DispatchAfterEvent =
        event.status === "completed"
          ? { ...event, status: "completed", result: event.result }
          : { ...event, status: "error", error: event.error };
      await settleAfter(store, settled, runtime.workUnit);
    },
  };
}
