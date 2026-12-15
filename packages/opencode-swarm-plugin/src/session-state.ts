/**
 * Session state persistence shared by swarm-mail and agent-mail.
 *
 * State is mirrored to disk so separate CLI invocations share it across
 * processes. Callers parameterise the state type and the log tag so error
 * output keeps its per-module prefix.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";

/**
 * Directory for persisting session state across CLI invocations
 * This allows `swarm tool` commands to share state
 */
export const SESSION_STATE_DIR =
  process.env.SWARM_STATE_DIR || join(tmpdir(), "swarm-sessions");

/**
 * Get the file path for a session's state
 */
export function getSessionStatePath(sessionID: string): string {
  // Sanitize sessionID to be filesystem-safe
  const safeID = sessionID.replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(SESSION_STATE_DIR, `${safeID}.json`);
}

/**
 * Load session state from disk
 */
export function loadSessionState<T>(
  sessionID: string,
  logTag: string,
): T | null {
  const path = getSessionStatePath(sessionID);
  try {
    if (existsSync(path)) {
      const data = readFileSync(path, "utf-8");
      return JSON.parse(data) as T;
    }
  } catch (error) {
    // File might be corrupted or inaccessible - ignore and return null
    console.warn(`[${logTag}] Could not load session state: ${error}`);
  }
  return null;
}

/**
 * Save session state to disk
 *
 * @param critical - log save failures as CRITICAL errors (agent-mail) instead
 *   of warnings (swarm-mail)
 * @returns true if save succeeded, false if failed
 */
export function saveSessionState<T>(
  sessionID: string,
  state: T,
  logTag: string,
  critical = false,
): boolean {
  try {
    // Ensure directory exists
    if (!existsSync(SESSION_STATE_DIR)) {
      mkdirSync(SESSION_STATE_DIR, { recursive: true });
    }
    const path = getSessionStatePath(sessionID);
    writeFileSync(path, JSON.stringify(state, null, 2));
    return true;
  } catch (error) {
    if (critical) {
      // Non-fatal - state just won't persist
      console.error(`[${logTag}] CRITICAL: Could not save session state: ${error}`);
      console.error(
        `[${logTag}] Session state will not persist across CLI invocations!`,
      );
    } else {
      console.warn(`[${logTag}] Could not save session state: ${error}`);
    }
    return false;
  }
}

/**
 * Delete session state from disk
 */
export function deleteSessionStateFile(sessionID: string): void {
  const path = getSessionStatePath(sessionID);
  try {
    if (existsSync(path)) {
      unlinkSync(path);
    }
  } catch {
    // Ignore errors on cleanup
  }
}
