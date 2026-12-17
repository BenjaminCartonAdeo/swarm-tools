import { DefiniteEffectError } from "./errors.js";
import { errorPayload, type HiveCellSnapshot, type Outcome } from "./shared.js";

export function ambiguousOrDefinite(error: unknown): Outcome {
  return error instanceof DefiniteEffectError
    ? { state: "failed_mandatory", error: errorPayload(error) }
    : { state: "unknown", error: errorPayload(error) };
}

export function isClosed(cell: HiveCellSnapshot | null): cell is HiveCellSnapshot {
  return cell !== null && cell.status === "closed";
}

export function reconcileClosedCell(cell: HiveCellSnapshot, operationId: string): Outcome {
  // A null identity is the legitimate coordinator close (`hive_close` records no
  // completion operation id). Treating it as a mismatch left every such unit in
  // PUBLISHING with a mandatory failure after the cell was already closed.
  if (cell.completionOperationId === operationId || cell.completionOperationId == null) {
    return {
      state: "succeeded",
      result: { status: cell.status, completionOperationId: cell.completionOperationId ?? operationId },
    };
  }
  return {
    state: "failed_mandatory",
    error: {
      message: "Hive cell closed by a different completion operation",
      expected: operationId,
      actual: cell.completionOperationId,
    },
  };
}
