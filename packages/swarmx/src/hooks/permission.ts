/**
 * Permission hook: refuses direct swarm CLI calls and worker mutations that the
 * dispatch capability no longer allows.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SwarmxRuntime } from "../types";
import { isSwarmCliToolCommand } from "./shell-command";
import { workerMutationDenial } from "./worker-mutation";

/** Protected OpenCode config files are excluded from worker file-mutation denials. */
export function isProtectedConfigPath(path: string): boolean {
  const normalized = resolve(path);
  return (
    normalized === resolve(join(homedir(), ".config", "opencode", "opencode.json")) ||
    normalized === resolve(join(homedir(), "Dev", ".opencode", "opencode.json"))
  );
}

/** Structural view of the host permission event the hook mutates. */
export interface PermissionEventLike {
  action: string;
  resources: readonly string[];
  sessionID: string;
  agent?: string;
  effect?: string;
  message?: string;
}

export async function evaluatePermission(
  event: PermissionEventLike,
  runtime: SwarmxRuntime,
): Promise<void> {
  if (event.action === "shell" && event.resources.some(isSwarmCliToolCommand)) {
    event.effect = "deny";
    event.message = "Use the swarmx plugin tools; direct swarm CLI calls bypass mission gates.";
    return;
  }
  if (["edit", "write", "patch", "shell"].includes(event.action)) {
    const reason = await workerMutationDenial(runtime, event.sessionID, event.agent);
    if (reason !== undefined) {
      event.effect = "deny";
      event.message = `worker dispatch capability is revoked, unbound, or not owned by this session (${reason}).`;
    }
  }
}
