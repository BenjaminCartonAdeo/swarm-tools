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

export interface DispatchHooks {
  before(event: DispatchBeforeEvent): Promise<void>;
  after(event: DispatchAfterEvent): Promise<void>;
}

export function createDispatchHooks(
  store: LegacyMissionStateStore,
  runtime: SwarmxRuntime,
  guards: BuildLockGuards,
  setActiveSession: (sessionID: string) => void,
): DispatchHooks {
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
      await gateBefore(store, event, runtime.workUnit);
    },

    async after(event) {
      if (event.tool === "shell") {
        await guards
          .release(event.id)
          .catch((error) => logSwallowed("swarmx:permission:release-build-lock", error, { call: event.id }));
      }
      const settled: DispatchAfterEvent =
        event.status === "completed"
          ? { ...event, status: "completed", result: event.result }
          : { ...event, status: "error", error: event.error };
      await settleAfter(store, settled, runtime.workUnit);
    },
  };
}
