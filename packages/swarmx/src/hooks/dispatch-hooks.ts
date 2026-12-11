/**
 * `execute.before` / `execute.after` hook bodies: build-lock serialisation and
 * the dispatch ledger gate/settlement.
 */
import { gateBefore, settleAfter, type DispatchAfterEvent, type DispatchBeforeEvent } from "../dispatch";
import { logSwallowed } from "../log";
import type { LegacyMissionStateStore } from "../state";
import type { SwarmxRuntime } from "../types";
import type { BuildLockGuards } from "./build-lock";
import { isBuildOrTestCommand } from "./shell-command";

/** Structural view of the host tool event shared by both hooks. */
export interface DispatchHookEvent {
  tool: string;
  sessionID: string;
  agent: string;
  messageID: string;
  id: string;
  input: unknown;
}

export interface DispatchAfterHookEvent extends DispatchHookEvent {
  status: string;
  result?: unknown;
  error?: unknown;
}

export interface DispatchHooks {
  before(event: DispatchHookEvent): Promise<void>;
  after(event: DispatchAfterHookEvent): Promise<void>;
}

export function createDispatchHooks(
  store: LegacyMissionStateStore,
  runtime: SwarmxRuntime,
  guards: BuildLockGuards,
  setActiveSession: (sessionID: string) => void,
): DispatchHooks {
  const toBefore = (event: DispatchHookEvent): DispatchBeforeEvent => ({
    tool: event.tool,
    sessionID: event.sessionID,
    agent: event.agent,
    messageID: event.messageID,
    id: event.id,
    input: event.input,
  });

  return {
    async before(event) {
      setActiveSession(event.sessionID);
      if (event.tool === "shell") {
        const input = event.input;
        if (typeof input === "object" && input !== null && "command" in input) {
          const command = input.command;
          if (typeof command === "string" && isBuildOrTestCommand(command)) {
            const acquired = await guards.acquire(event.sessionID, event.id, command).catch(() => false);
            if (!acquired) {
              throw new Error(
                "another build/test is already running in this project; wait for it to finish before compiling again.",
              );
            }
          }
        }
      }
      await gateBefore(store, toBefore(event), runtime.workUnit);
    },

    async after(event) {
      if (event.tool === "shell") {
        await guards
          .release(event.id)
          .catch((error) => logSwallowed("swarmx:permission:release-build-lock", error, { call: event.id }));
      }
      const base = toBefore(event);
      const settled: DispatchAfterEvent =
        event.status === "completed"
          ? { ...base, status: "completed", result: event.result }
          : { ...base, status: "error", error: event.error };
      await settleAfter(store, settled, runtime.workUnit);
    },
  };
}
