/**
 * Typed errors raised by the cell event store.
 *
 * Both errors are already part of the public surface of `hive/store`, so they
 * live here unchanged and are re-exported by the barrel.
 *
 * @module beads/store/errors
 */

/**
 * Thrown by the guarded close when its event insert lost the guard (cell not
 * open, or identity already set, or cell missing). The whole batch was a no-op.
 * The adapter re-reads the cell to classify the outcome.
 */
export class CellCloseRejectedError extends Error {
  readonly cellId: string;
  constructor(cellId: string) {
    super(`[BeadsStore] close rejected by guard: ${cellId}`);
    this.name = "CellCloseRejectedError";
    this.cellId = cellId;
  }
}

/** Thrown when an operation targets a cell that does not exist. */
export class CellNotFoundError extends Error {
  readonly cellId: string;
  constructor(cellId: string) {
    super(`[HiveAdapter] Bead not found: ${cellId}`);
    this.name = "CellNotFoundError";
    this.cellId = cellId;
  }
}
