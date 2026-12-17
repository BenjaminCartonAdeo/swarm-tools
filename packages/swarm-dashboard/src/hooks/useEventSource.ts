/**
 * Generic EventSource hook with native reconnection
 *
 * EventSource reconnects on its own, honouring the server's `retry:` pacing
 * and replaying from the last seen `id:` via `Last-Event-ID`. This hook only
 * wraps it for connection-state tracking, cursor persistence across page
 * reloads, and cleanup on unmount.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { UseEventSourceState } from "../lib/types";
import { useCursorPersistence } from "./useCursorPersistence";

interface UseEventSourceOptions {
  /** Called when a message is received */
  onMessage?: (event: MessageEvent) => void;
  /** Called when connection opens */
  onOpen?: () => void;
  /** Called when connection closes or errors */
  onError?: (error: Error) => void;
}

export function useEventSource(
  url: string | null,
  options: UseEventSourceOptions = {}
) {
  const {
    onMessage,
    onOpen,
    onError,
  } = options;

  const [state, setState] = useState<UseEventSourceState>({
    state: "connecting",
    retryCount: 0,
  });

  const eventSourceRef = useRef<EventSource | null>(null);
  const unmountedRef = useRef(false);
  
  // Cursor persistence for resumable streams
  const { getCursor, setCursor } = useCursorPersistence(url || "");
  
  // Store callbacks in refs to avoid reconnection on callback changes
  // This is the key fix - callbacks changing shouldn't trigger reconnect
  const onMessageRef = useRef(onMessage);
  const onOpenRef = useRef(onOpen);
  const onErrorRef = useRef(onError);
  
  // Update refs when callbacks change (without triggering reconnect)
  useEffect(() => {
    onMessageRef.current = onMessage;
  }, [onMessage]);
  
  useEffect(() => {
    onOpenRef.current = onOpen;
  }, [onOpen]);
  
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  const connect = useCallback(() => {
    if (!url || unmountedRef.current) return;

    // Close existing connection
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    setState((prev) => ({
      ...prev,
      state: prev.retryCount > 0 ? "reconnecting" : "connecting",
    }));

    try {
      // EventSource automatically sends Last-Event-ID header on same-page reconnects
      // But NOT across page reloads - so we add cursor query param for initial load
      let connectionUrl = url;
      const lastCursor = getCursor();
      if (lastCursor) {
        const urlObj = new URL(url);
        urlObj.searchParams.set("cursor", lastCursor);
        connectionUrl = urlObj.toString();
      }
      
      const es = new EventSource(connectionUrl);
      eventSourceRef.current = es;

      es.onopen = () => {
        if (unmountedRef.current) {
          es.close();
          return;
        }
        
        setState((prev) => ({
          ...prev,
          state: "connected",
          error: undefined,
        }));
        
        // Use ref to get latest callback without causing reconnect
        onOpenRef.current?.();
      };

      es.onmessage = (event: MessageEvent) => {
        if (unmountedRef.current) return;

        // Persist cursor to localStorage for page reload recovery.
        // EventSource replays from the last seen id natively within a page.
        if (event.lastEventId) {
          setCursor(event.lastEventId);
        }
        
        // Use ref to get latest callback without causing reconnect
        onMessageRef.current?.(event);
      };

      es.onerror = () => {
        if (unmountedRef.current) return;

        // The browser reconnects on its own; only surface health state here.
        const error = new Error("EventSource connection error");

        setState((prev) => ({
          ...prev,
          state: "error",
          error,
          retryCount: prev.retryCount + 1,
        }));

        // Use ref to get latest callback without causing reconnect
        onErrorRef.current?.(error);
      };
    } catch (error) {
      setState((prev) => ({
        ...prev,
        state: "error",
        error: error instanceof Error ? error : new Error(String(error)),
      }));
      
      onErrorRef.current?.(
        error instanceof Error ? error : new Error(String(error))
      );
    }
  // Callbacks are stored in refs, so they don't need to be dependencies
  // This prevents reconnection when callbacks change (the key fix!)
  // getCursor and setCursor are stable (memoized by useCursorPersistence)
  }, [url, getCursor, setCursor]);

  const disconnect = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    setState((prev) => ({
      ...prev,
      state: "closed",
    }));
  }, []);

  // Connect on mount or URL change
  useEffect(() => {
    // Reset unmounted flag on mount
    unmountedRef.current = false;
    
    if (url) {
      connect();
    }
    
    return () => {
      unmountedRef.current = true;
      disconnect();
    };
  }, [url, connect, disconnect]);

  return {
    ...state,
    /** Manually disconnect */
    disconnect,
  };
}
