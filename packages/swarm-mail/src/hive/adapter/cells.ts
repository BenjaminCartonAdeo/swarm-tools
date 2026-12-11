/**
 * Cell operations of the HiveAdapter: create, read, update, status, close,
 * reopen and delete.
 *
 * @module beads/adapter/cells
 */

import type { DatabaseAdapter } from "../../types/database.js";
import type { HiveAdapter } from "../../types/hive-adapter.js";
import type { CellEvent } from "../events.js";
import { getCell, queryCells } from "../projections.js";
import {
  CellCloseRejectedError,
  CellNotFoundError,
  OperationIdConflictError,
  appendCellEvent,
} from "../store.js";
import { generateBeadId } from "./ids.js";

/** Methods provided by this module. */
export type CellOperations = Pick<
  HiveAdapter,
  | "createCell"
  | "getCell"
  | "queryCells"
  | "updateCell"
  | "changeCellStatus"
  | "closeCell"
  | "reopenCell"
  | "deleteCell"
>;

/**
 * Classify a guarded-close rejection from the current cell state:
 * missing → CellNotFoundError; closed with the same identity (incl. both null
 * for manual closes) → idempotent success; otherwise conflict.
 */
async function classifyCloseRejection(
  db: DatabaseAdapter,
  projectKey: string,
  cellId: string,
  completionOperationId: string | undefined,
): Promise<void> {
  const current = await getCell(db, projectKey, cellId);
  if (!current) throw new CellNotFoundError(cellId);
  // Manual close (no identity) of a closed cell stays a silent no-op (legacy behaviour).
  if (!completionOperationId && current.status === "closed") return;
  const expected = completionOperationId ?? null;
  if (current.status === "closed" && (current.completion_operation_id ?? null) === expected) return;
  throw new OperationIdConflictError(
    completionOperationId ?? "",
    new Error(`cell ${cellId} closed with completion identity ${current.completion_operation_id ?? "<none>"}`),
    "beads.completion",
  );
}

/** Build the cell-operation slice of the HiveAdapter. */
export function cellOperations(db: DatabaseAdapter): CellOperations {
  return {
    // ============================================================================
    // Core Bead Operations
    // ============================================================================

    async createCell(projectKeyParam, options, projectPath?) {
      const findByOperationId = async () => {
        if (!options.operation_id) return null;
        const [found] = await queryCells(db, projectKeyParam, {
          operation_id: options.operation_id,
          include_deleted: true,
          limit: 1,
        });
        return found ?? null;
      };

      // Idempotency: a known operation_id returns the existing cell
      const existing = await findByOperationId();
      if (existing) return existing;

      // Create bead_created event
      const event: CellEvent = {
        type: "cell_created",
        project_key: projectKeyParam,
        cell_id: generateBeadId(projectKeyParam),
        timestamp: Date.now(),
        title: options.title,
        description: options.description || null,
        issue_type: options.type,
        priority: options.priority ?? 2,
        parent_id: options.parent_id || null,
        created_by: options.created_by || null,
        ...(options.operation_id ? { operation_id: options.operation_id } : {}),
        metadata: options.metadata || null,
      } as any;

      try {
        await appendCellEvent(event, projectPath, db);
      } catch (error) {
        // Only a lost race on idx_beads_operation_id is an idempotent duplicate
        if (!(error instanceof OperationIdConflictError)) throw error;
        const winner = await findByOperationId();
        if (winner) return winner;
        throw error;
      }

      // If assignee provided, emit bead_assigned event
      if (options.assignee) {
        const assignEvent: CellEvent = {
          type: "cell_assigned",
          project_key: projectKeyParam,
          cell_id: event.cell_id,
          timestamp: Date.now(),
          assignee: options.assignee,
          assigned_by: options.created_by || null,
        } as any;
        await appendCellEvent(assignEvent, projectPath, db);
      }

      // Return the created bead from projection
      const bead = await getCell(db, projectKeyParam, event.cell_id);
      if (!bead) {
        throw new Error(
          `[HiveAdapter] Failed to create bead - not found after insert`,
        );
      }
      return bead;
    },

    async getCell(projectKeyParam, cellId, projectPath?) {
      return getCell(db, projectKeyParam, cellId);
    },

    async queryCells(projectKeyParam, options?, projectPath?) {
      return queryCells(db, projectKeyParam, options);
    },

    async updateCell(projectKeyParam, cellId, options, projectPath?) {
      const existingBead = await getCell(db, projectKeyParam, cellId);
      if (!existingBead) {
        throw new Error(`[HiveAdapter] Bead not found: ${cellId}`);
      }

      const changes: Record<string, { old: unknown; new: unknown }> = {};

      if (options.title && options.title !== existingBead.title) {
        changes.title = { old: existingBead.title, new: options.title };
      }
      if (options.description !== undefined && options.description !== existingBead.description) {
        changes.description = { old: existingBead.description, new: options.description };
      }
      if (options.priority !== undefined && options.priority !== existingBead.priority) {
        changes.priority = { old: existingBead.priority, new: options.priority };
      }
      if (options.assignee !== undefined && options.assignee !== existingBead.assignee) {
        changes.assignee = { old: existingBead.assignee, new: options.assignee };
      }

      if (Object.keys(changes).length === 0) {
        return existingBead; // No changes
      }

      const event: CellEvent = {
        type: "cell_updated",
        project_key: projectKeyParam,
        cell_id: cellId,
        timestamp: Date.now(),
        changes,
        updated_by: options.updated_by || null,
      } as any;

      await appendCellEvent(event, projectPath, db);

      const updated = await getCell(db, projectKeyParam, cellId);
      if (!updated) {
        throw new Error(`[HiveAdapter] Bead disappeared after update: ${cellId}`);
      }
      return updated;
    },

    async changeCellStatus(projectKeyParam, cellId, toStatus, options?, projectPath?) {
      const existingBead = await getCell(db, projectKeyParam, cellId);
      if (!existingBead) {
        throw new Error(`[HiveAdapter] Bead not found: ${cellId}`);
      }

      const event: CellEvent = {
        type: "cell_status_changed",
        project_key: projectKeyParam,
        cell_id: cellId,
        timestamp: Date.now(),
        from_status: existingBead.status,
        to_status: toStatus,
        reason: options?.reason || null,
        changed_by: options?.changed_by || null,
      } as any;

      await appendCellEvent(event, projectPath, db);

      const updated = await getCell(db, projectKeyParam, cellId);
      if (!updated) {
        throw new Error(`[HiveAdapter] Bead disappeared after status change: ${cellId}`);
      }
      return updated;
    },

    async closeCell(projectKeyParam, cellId, reason, options?, projectPath?) {
      const existingBead = await getCell(db, projectKeyParam, cellId);
      if (!existingBead) {
        throw new CellNotFoundError(cellId);
      }

      const completionOperationId = options?.completion_operation_id;
      if (!completionOperationId && existingBead.status === "closed") {
        // Manual close of an already-closed cell: legacy silent no-op, no event.
        return existingBead;
      }
      if (completionOperationId && existingBead.status === "closed") {
        // Idempotent completion: same identity → return the already-closed cell.
        if (existingBead.completion_operation_id === completionOperationId) return existingBead;
        throw new OperationIdConflictError(
          completionOperationId,
          new Error(`cell ${cellId} already closed with completion identity ${existingBead.completion_operation_id ?? "<none>"}`),
          "beads.completion",
        );
      }

      const event: CellEvent = {
        type: "cell_closed",
        project_key: projectKeyParam,
        cell_id: cellId,
        timestamp: Date.now(),
        reason,
        closed_by: options?.closed_by || null,
        files_touched: options?.files_touched || null,
        duration_ms: options?.duration_ms || null,
        result: options?.result || null,
        ...(completionOperationId ? { completion_operation_id: completionOperationId } : {}),
      } as any;

      await appendCellEvent(event, projectPath, db).catch(async (error: unknown) => {
        if (!(error instanceof CellCloseRejectedError)) throw error;
        // The guarded batch was a no-op. Classify from current state.
        await classifyCloseRejection(db, projectKeyParam, cellId, completionOperationId);
      });

      const updated = await getCell(db, projectKeyParam, cellId);
      if (!updated) {
        throw new Error(`[HiveAdapter] Bead disappeared after close: ${cellId}`);
      }
      return updated;
    },

    async reopenCell(projectKeyParam, cellId, options?, projectPath?) {
      const existingBead = await getCell(db, projectKeyParam, cellId);
      if (!existingBead) {
        throw new Error(`[HiveAdapter] Bead not found: ${cellId}`);
      }

      const event: CellEvent = {
        type: "cell_reopened",
        project_key: projectKeyParam,
        cell_id: cellId,
        timestamp: Date.now(),
        reason: options?.reason || null,
        reopened_by: options?.reopened_by || null,
      } as any;

      await appendCellEvent(event, projectPath, db);

      const updated = await getCell(db, projectKeyParam, cellId);
      if (!updated) {
        throw new Error(`[HiveAdapter] Bead disappeared after reopen: ${cellId}`);
      }
      return updated;
    },

    async deleteCell(projectKeyParam, cellId, options?, projectPath?) {
      const existingBead = await getCell(db, projectKeyParam, cellId);
      if (!existingBead) {
        throw new Error(`[HiveAdapter] Bead not found: ${cellId}`);
      }

      const event: CellEvent = {
        type: "cell_deleted",
        project_key: projectKeyParam,
        cell_id: cellId,
        timestamp: Date.now(),
        reason: options?.reason || null,
        deleted_by: options?.deleted_by || null,
      } as any;

      await appendCellEvent(event, projectPath, db);
    },
  };
}
