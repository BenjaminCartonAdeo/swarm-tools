/**
 * Cell tree hook
 *
 * Folds the cell event stream into a parent/child tree. Keeping the
 * projection here lets CellsPane stay presentational.
 */

import { useMemo } from 'react';
import type { Cell } from '../components/CellNode';
import type {
  AgentEvent,
  CellCreatedEvent,
  CellUpdatedEvent,
  CellStatusChangedEvent,
  CellClosedEvent,
} from '../lib/types';

function getEventsByType<T extends AgentEvent["type"]>(events: AgentEvent[], type: T) {
  return events.filter((e) => e.type === type) as Extract<AgentEvent, { type: T }>[];
}

/**
 * Build the cell map from creation and mutation events.
 */
function buildCellMap(events: AgentEvent[]): Map<string, Cell> {
  const cellMap = new Map<string, Cell>();

  // Initialize from cell_created events
  for (const event of getEventsByType(events, "cell_created") as CellCreatedEvent[]) {
    cellMap.set(event.cell_id, {
      id: event.cell_id,
      title: event.title,
      status: 'open',
      priority: event.priority ?? 3,
      issue_type: (event.issue_type as Cell['issue_type']) ?? 'task',
      parent_id: event.parent_id ?? undefined,
    });
  }

  // Apply updates
  for (const event of getEventsByType(events, "cell_updated") as CellUpdatedEvent[]) {
    const cell = cellMap.get(event.cell_id);
    if (!cell) continue;
    if (event.title !== undefined) cell.title = event.title;
    // Note: Cell type doesn't have description field
    if (event.priority !== undefined) cell.priority = event.priority;
    if (event.status !== undefined) {
      cell.status = event.status as Cell['status'];
    }
  }

  // Apply status changes
  for (const event of getEventsByType(events, "cell_status_changed") as CellStatusChangedEvent[]) {
    const cell = cellMap.get(event.cell_id);
    if (cell) {
      cell.status = event.to_status as Cell['status'];
    }
  }

  // Apply closed events
  for (const event of getEventsByType(events, "cell_closed") as CellClosedEvent[]) {
    const cell = cellMap.get(event.cell_id);
    if (cell) {
      cell.status = 'closed';
    }
  }

  return cellMap;
}

/**
 * Link children to parents and return the sorted roots.
 */
function assembleTree(cellMap: Map<string, Cell>): Cell[] {
  const rootCells: Cell[] = [];
  const childrenMap = new Map<string, Cell[]>();

  // Group children by parent_id
  for (const cell of cellMap.values()) {
    if (cell.parent_id) {
      const siblings = childrenMap.get(cell.parent_id) || [];
      siblings.push(cell);
      childrenMap.set(cell.parent_id, siblings);
    } else {
      rootCells.push(cell);
    }
  }

  // Attach children to parents
  for (const cell of cellMap.values()) {
    const children = childrenMap.get(cell.id);
    if (children) {
      cell.children = children.sort((a, b) => a.priority - b.priority);
    }
  }

  // Sort root cells by priority
  return rootCells.sort((a, b) => a.priority - b.priority);
}

/**
 * Fold cell events into a priority-sorted cell tree.
 */
export function buildCellTree(events: AgentEvent[]): Cell[] {
  console.log("[CellsPane] Computing cells from", events.length, "events");
  return assembleTree(buildCellMap(events));
}

/**
 * Memoized cell tree for the cells pane.
 */
export function useCells(events: AgentEvent[]): Cell[] {
  return useMemo(() => buildCellTree(events), [events]);
}

/**
 * Count cells in the tree, optionally filtered by status.
 */
export function countCells(cells: Cell[], status?: Cell['status']): number {
  return cells.reduce((count, cell) => {
    const own = status === undefined || cell.status === status ? 1 : 0;
    const children = cell.children?.filter((c) => status === undefined || c.status === status).length || 0;
    return count + own + children;
  }, 0);
}
