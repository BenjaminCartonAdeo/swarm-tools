/**
 * Agent Mail — session identity and persistence
 *
 * Session state is cached in memory and mirrored to disk so CLI invocations
 * share it across processes.
 */
import type { AgentMailState } from "./types.js";
import { AgentMailNotInitializedError } from "./errors.js";
import {
  loadSessionState as loadSessionStateGeneric,
  saveSessionState as saveSessionStateGeneric,
  deleteSessionStateFile,
} from "../session-state.js";

/**
 * Load session state from disk
 */
function loadSessionState(sessionID: string): AgentMailState | null {
  return loadSessionStateGeneric<AgentMailState>(sessionID, "agent-mail");
}

/**
 * Save session state to disk
 *
 * @returns true if save succeeded, false if failed
 */
function saveSessionState(sessionID: string, state: AgentMailState): boolean {
  return saveSessionStateGeneric(sessionID, state, "agent-mail", true);
}

/**
 * Delete session state from disk
 */
function deleteSessionState(sessionID: string): void {
  deleteSessionStateFile(sessionID);
}

/**
 * State storage keyed by sessionID.
 * In-memory cache that also persists to disk for CLI usage.
 */
const sessionStates = new Map<string, AgentMailState>();

/**
 * Get Agent Mail state for a session, or throw if not initialized
 *
 * Checks in-memory cache first, then falls back to disk storage.
 * This allows CLI invocations to share state across calls.
 */
function requireState(sessionID: string): AgentMailState {
  // Check in-memory cache first
  let state = sessionStates.get(sessionID);

  // If not in memory, try loading from disk
  if (!state) {
    state = loadSessionState(sessionID) ?? undefined;
    if (state) {
      // Cache in memory for subsequent calls in same process
      sessionStates.set(sessionID, state);
    }
  }

  if (!state) {
    throw new AgentMailNotInitializedError();
  }
  return state;
}

/**
 * Store Agent Mail state for a session
 *
 * Saves to both in-memory cache and disk for CLI persistence.
 */
function setState(sessionID: string, state: AgentMailState): void {
  sessionStates.set(sessionID, state);
  saveSessionState(sessionID, state);
}

/**
 * Get state if exists (for cleanup hooks)
 *
 * Checks in-memory cache first, then falls back to disk storage.
 */
function getState(sessionID: string): AgentMailState | undefined {
  let state = sessionStates.get(sessionID);
  if (!state) {
    state = loadSessionState(sessionID) ?? undefined;
    if (state) {
      sessionStates.set(sessionID, state);
    }
  }
  return state;
}

/**
 * Clear state for a session
 *
 * Removes from both in-memory cache and disk.
 */
function clearState(sessionID: string): void {
  sessionStates.delete(sessionID);
  deleteSessionState(sessionID);
}

export { requireState, setState, getState, clearState, sessionStates };
