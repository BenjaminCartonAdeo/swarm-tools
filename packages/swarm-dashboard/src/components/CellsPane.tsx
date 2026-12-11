import { useState } from 'react';
import { CellNode } from './CellNode';
import { countCells, useCells } from '../hooks/useCells';
import type { AgentEvent } from '../lib/types';

interface CellsPaneProps {
  /** Events array from useSwarmSocket hook */
  events: AgentEvent[];
  onCellSelect?: (cellId: string) => void;
}

/**
 * Cells pane component displaying epic/subtask hierarchy
 * 
 * Features:
 * - Tree view with expandable epics
 * - Status icons (○ open, ◐ in_progress, ● closed, ⊘ blocked)
 * - Priority badges (P0-P3) with Catppuccin colors
 * - Cell selection with highlight
 * - Real-time updates via WebSocket events
 */
export const CellsPane = ({ events, onCellSelect }: CellsPaneProps) => {
  const [selectedCellId, setSelectedCellId] = useState<string | null>(null);

  // Derive cell tree from events
  const cells = useCells(events);

  const handleSelect = (cellId: string) => {
    setSelectedCellId(cellId);
    if (onCellSelect) {
      onCellSelect(cellId);
    }
  };

  const openCellsCount = countCells(cells, 'open');
  const totalCellsCount = countCells(cells);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        backgroundColor: 'var(--background1)',
        borderRadius: '0.5rem',
        border: '1px solid var(--surface0, #313244)',
        overflow: 'hidden',
      }}
    >
      {/* Header */}
      <div
        style={{
          padding: '0.75rem 1rem',
          borderBottom: '1px solid var(--surface0, #313244)',
        }}
      >
        <h2
          style={{
            fontSize: '1.125rem',
            fontWeight: 600,
            color: 'var(--foreground0)',
            margin: 0,
          }}
        >
          Cells
        </h2>
        <p
          style={{
            fontSize: '0.875rem',
            color: 'var(--foreground2)',
            margin: '0.25rem 0 0',
          }}
        >
          {totalCellsCount} cells · {openCellsCount} open
        </p>
      </div>

      {/* Tree view */}
      <div style={{ flex: 1, overflowY: 'auto' }}>
        {cells.length === 0 ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              height: '100%',
              color: 'var(--foreground2)',
            }}
          >
            No cells found
          </div>
        ) : (
          <div style={{ padding: '0.25rem 0' }}>
            {cells.map((cell) => (
              <CellNode
                key={cell.id}
                cell={cell}
                isSelected={selectedCellId === cell.id}
                onSelect={handleSelect}
              />
            ))}
          </div>
        )}
      </div>

      {/* Footer with legend */}
      <div
        style={{
          padding: '0.5rem 1rem',
          borderTop: '1px solid var(--surface0, #313244)',
          backgroundColor: 'var(--surface0, #313244)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '1rem',
            fontSize: '0.75rem',
            color: 'var(--foreground2)',
          }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
            <span style={{ color: 'var(--foreground1)' }}>○</span> Open
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
            <span style={{ color: 'var(--yellow, #f9e2af)' }}>◐</span> In Progress
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
            <span style={{ color: 'var(--green, #a6e3a1)' }}>●</span> Closed
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
            <span style={{ color: 'var(--red, #f38ba8)' }}>⊘</span> Blocked
          </span>
        </div>
      </div>
    </div>
  );
};
