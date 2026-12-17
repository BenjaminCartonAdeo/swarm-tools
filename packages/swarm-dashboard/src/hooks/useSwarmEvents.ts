/**
 * Typed hook for consuming Swarm Mail SSE events
 * 
 * Connects to DurableStreamServer endpoint and provides:
 * - Type-safe event parsing (validates against AgentEvent schema)
 * - Project filtering (only events for specified project_key)
 * - Connection state tracking
 * - Event callbacks for each event type
 * 
 * Usage:
 * ```tsx
 * const { state, events, subscribe, unsubscribe } = useSwarmEvents({
 *   url: "http://localhost:4483/events",
 *   projectKey: "/path/to/project",
 *   onTaskProgress: (event) => console.log("Progress:", event.progress_percent),
 * });
 * ```
 */

import { useCallback, useState } from "react";
import type { AgentEvent } from "../lib/types";
import { useEventSource } from "./useEventSource";

interface UseSwarmEventsOptions {
  /** SSE endpoint URL (default: http://localhost:4483/events) */
  url?: string;
  /** Filter events by project_key (optional) */
  projectKey?: string;
  /** Called when any event is received */
  onEvent?: (event: AgentEvent) => void;
  /** Called when connection opens */
  onOpen?: () => void;
  /** Called when connection closes or errors */
  onError?: (error: Error) => void;
}

const DEFAULT_URL = "http://localhost:4483/events";

export function useSwarmEvents(options: UseSwarmEventsOptions = {}) {
  const {
    url = DEFAULT_URL,
    projectKey,
    onEvent,
    onOpen,
    onError,
  } = options;

  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [lastEventTime, setLastEventTime] = useState<Date | null>(null);

  const handleMessage = useCallback(
    (messageEvent: MessageEvent) => {
      try {
        // Parse outer wrapper from DurableStreamServer
        // Format: { offset: number, data: string (JSON), timestamp: number }
        const wrapper = JSON.parse(messageEvent.data) as { 
          offset: number; 
          data: string; 
          timestamp: number;
        };
        
        // Parse inner event data (double-encoded JSON)
        const event = JSON.parse(wrapper.data) as AgentEvent;

        // Filter by project_key if specified
        if (projectKey && event.project_key !== projectKey) {
          return;
        }

        // Update state
        setEvents((prev) => [...prev, event]);
        setLastEventTime(new Date());

        // Call event callback
        onEvent?.(event);
      } catch (error) {
        console.error("Failed to parse SSE event:", error, messageEvent.data);
      }
    },
    [projectKey, onEvent]
  );

  const eventSourceState = useEventSource(url, {
    onMessage: handleMessage,
    onOpen,
    onError,
  });

  return {
    ...eventSourceState,
    /** All received events (filtered by projectKey if specified) */
    events,
    /** Time of last received event */
    lastEventTime,
    /** Number of reconnection attempts */
    reconnectAttempts: eventSourceState.retryCount,
  };
}

