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
  if (cell.completionOperationId === operationId) {
    return { state: "succeeded", result: { status: cell.status, completionOperationId: operationId } };
  }
  return {
    state: "failed_mandatory",
    error: {
      message: "Hive cell closed without matching completion identity",
      expected: operationId,
      actual: cell.completionOperationId ?? null,
    },
  };
}
