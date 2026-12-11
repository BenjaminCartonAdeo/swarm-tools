/**
 * Event filtering hook
 *
 * Encodes the pane's filter semantics (exact match plus category prefix
 * matching) so EventsPane only renders the result.
 */

import { useMemo } from 'react';
import type { AgentEvent } from '../lib/types';

export type EventFilter = AgentEvent["type"] | "all";

const CATEGORY_PREFIXES = ["agent_", "task_", "message_", "file_"] as const;

/**
 * True when the event should be shown for the given filter.
 */
export function matchesFilter(event: AgentEvent, filter: EventFilter): boolean {
  if (filter === "all") return true;
  if (filter === event.type) return true;
  // Category prefix matching
  return CATEGORY_PREFIXES.some(
    (prefix) => filter.startsWith(prefix) && event.type.startsWith(prefix),
  );
}

/**
 * Filter events and reverse them so the newest is first.
 */
export function filterEvents(events: AgentEvent[], filter: EventFilter): AgentEvent[] {
  const filtered = events.filter((event) => matchesFilter(event, filter));
  // Reverse to show newest first
  return [...filtered].reverse();
}

/**
 * Memoized filtered event list.
 */
export function useFilteredEvents(events: AgentEvent[], filter: EventFilter): AgentEvent[] {
  return useMemo(() => filterEvents(events, filter), [events, filter]);
}
