/**
 * Hook for persisting SSE/WebSocket cursor position across page reloads
 *
 * Features:
 * - Stores last-seen cursor in localStorage
 * - Key format: swarm-cursor-{endpoint}
 * - Handles null cursors gracefully
 * - Different endpoints get different storage keys
 *
 * Usage:
 * ```tsx
 * const { getCursor, setCursor } = useCursorPersistence("http://localhost:8080/events");
 *
 * // Get last cursor on mount
 * const lastCursor = getCursor();
 *
 * // Update cursor when new events arrive
 * setCursor(event.id);
 * ```
 */

import { useCallback } from "react";

/**
 * Hook for persisting cursor position in localStorage
 *
 * @param endpoint - The SSE/WebSocket endpoint URL (used as storage key suffix)
 * @returns Object with getCursor and setCursor methods
 */
export function useCursorPersistence(endpoint: string) {
  const storageKey = `swarm-cursor-${endpoint}`;

  /**
   * Get the last stored cursor for this endpoint.
   * Returns null when nothing is stored.
   */
  const getCursor = useCallback((): string | null => {
    try {
      return localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  }, [storageKey]);

  /**
   * Store a new cursor value for this endpoint.
   * Pass null to clear the stored cursor.
   */
  const setCursor = useCallback(
    (cursor: string | null) => {
      try {
        if (cursor === null) {
          localStorage.removeItem(storageKey);
        } else {
          localStorage.setItem(storageKey, cursor);
        }
      } catch {
        // localStorage quota exceeded or disabled
      }
    },
    [storageKey]
  );

  return {
    getCursor,
    setCursor,
  };
}
