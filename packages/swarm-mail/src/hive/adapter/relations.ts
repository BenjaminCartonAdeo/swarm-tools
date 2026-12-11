/**
 * Relation operations of the HiveAdapter: dependencies, labels, comments and
 * epic children.
 *
 * @module beads/adapter/relations
 */

import type { DatabaseAdapter } from "../../types/database.js";
import type { HiveAdapter } from "../../types/hive-adapter.js";
import type { CellEvent } from "../events.js";
import {
  getBlockers,
  getComments,
  getDependencies,
  getDependents,
  getLabels,
  isBlocked,
  queryCells,
  getCell,
} from "../projections.js";
import { appendCellEvent } from "../store.js";

/** Methods provided by this module. */
export type RelationOperations = Pick<
  HiveAdapter,
  | "addDependency"
  | "removeDependency"
  | "getDependencies"
  | "getDependents"
  | "isBlocked"
  | "getBlockers"
  | "addLabel"
  | "removeLabel"
  | "getLabels"
  | "getCellsWithLabel"
  | "addComment"
  | "updateComment"
  | "deleteComment"
  | "getComments"
  | "addChildToEpic"
  | "removeChildFromEpic"
  | "getEpicChildren"
  | "isEpicClosureEligible"
>;

/** Build the dependency/label/comment/epic slice of the HiveAdapter. */
export function relationOperations(db: DatabaseAdapter): RelationOperations {
  return {
    // ============================================================================
    // Dependency Operations
    // ============================================================================

    async addDependency(projectKeyParam, cellId, dependsOnId, relationship, options?, projectPath?) {
      // Validate both beads exist
      const sourceBead = await getCell(db, projectKeyParam, cellId);
      if (!sourceBead) {
        throw new Error(`[HiveAdapter] Bead not found: ${cellId}`);
      }

      const targetCell = await getCell(db, projectKeyParam, dependsOnId);
      if (!targetCell) {
        throw new Error(`[HiveAdapter] Target bead not found: ${dependsOnId}`);
      }

      // Prevent self-dependency
      if (cellId === dependsOnId) {
        throw new Error(`[HiveAdapter] Bead cannot depend on itself`);
      }

      // Check for cycles (import at runtime to avoid circular deps)
      const { wouldCreateCycle } = await import("../dependencies.js");
      const hasCycle = await wouldCreateCycle(db, cellId, dependsOnId);
      if (hasCycle) {
        throw new Error(`[HiveAdapter] Adding dependency would create a cycle`);
      }

      const event: CellEvent = {
        type: "cell_dependency_added",
        project_key: projectKeyParam,
        cell_id: cellId,
        timestamp: Date.now(),
        dependency: {
          target: dependsOnId,
          type: relationship,
        },
        reason: options?.reason || null,
        added_by: options?.added_by || null,
      } as any;

      await appendCellEvent(event, projectPath, db);

      const deps = await getDependencies(db, projectKeyParam, cellId);
      const dep = deps.find((d) => d.depends_on_id === dependsOnId && d.relationship === relationship);
      if (!dep) {
        throw new Error(`[HiveAdapter] Dependency not found after insert`);
      }
      return dep;
    },

    async removeDependency(projectKeyParam, cellId, dependsOnId, relationship, options?, projectPath?) {
      const event: CellEvent = {
        type: "cell_dependency_removed",
        project_key: projectKeyParam,
        cell_id: cellId,
        timestamp: Date.now(),
        dependency: {
          target: dependsOnId,
          type: relationship,
        },
        reason: options?.reason || null,
        removed_by: options?.removed_by || null,
      } as any;

      await appendCellEvent(event, projectPath, db);
    },

    async getDependencies(projectKeyParam, cellId, projectPath?) {
      return getDependencies(db, projectKeyParam, cellId);
    },

    async getDependents(projectKeyParam, cellId, projectPath?) {
      return getDependents(db, projectKeyParam, cellId);
    },

    async isBlocked(projectKeyParam, cellId, projectPath?) {
      return isBlocked(db, projectKeyParam, cellId);
    },

    async getBlockers(projectKeyParam, cellId, projectPath?) {
      return getBlockers(db, projectKeyParam, cellId);
    },

    // ============================================================================
    // Label Operations
    // ============================================================================

    async addLabel(projectKeyParam, cellId, label, options?, projectPath?) {
      const event: CellEvent = {
        type: "cell_label_added",
        project_key: projectKeyParam,
        cell_id: cellId,
        timestamp: Date.now(),
        label,
        added_by: options?.added_by || null,
      } as any;

      await appendCellEvent(event, projectPath, db);

      return {
        cell_id: cellId,
        label,
        created_at: event.timestamp,
      };
    },

    async removeLabel(projectKeyParam, cellId, label, options?, projectPath?) {
      const event: CellEvent = {
        type: "cell_label_removed",
        project_key: projectKeyParam,
        cell_id: cellId,
        timestamp: Date.now(),
        label,
        removed_by: options?.removed_by || null,
      } as any;

      await appendCellEvent(event, projectPath, db);
    },

    async getLabels(projectKeyParam, cellId, projectPath?) {
      return getLabels(db, projectKeyParam, cellId);
    },

    async getCellsWithLabel(projectKeyParam, label, projectPath?) {
      return queryCells(db, projectKeyParam, { labels: [label] });
    },

    // ============================================================================
    // Comment Operations
    // ============================================================================

    async addComment(projectKeyParam, cellId, author, body, options?, projectPath?) {
      const event: CellEvent = {
        type: "cell_comment_added",
        project_key: projectKeyParam,
        cell_id: cellId,
        timestamp: Date.now(),
        author,
        body,
        parent_comment_id: options?.parent_id || null,
        metadata: options?.metadata || null,
      } as any;

      await appendCellEvent(event, projectPath, db);

      // Get the comment from projection
      const comments = await getComments(db, projectKeyParam, cellId);
      const comment = comments[comments.length - 1]; // Last inserted
      if (!comment) {
        throw new Error(`[HiveAdapter] Comment not found after insert`);
      }
      return comment;
    },

    async updateComment(projectKeyParam, commentId, newBody, updated_by, projectPath?) {
      const event: CellEvent = {
        type: "cell_comment_updated",
        project_key: projectKeyParam,
        cell_id: "", // Not needed for comment update
        timestamp: Date.now(),
        comment_id: commentId,
        new_body: newBody,
        updated_by,
      } as any;

      await appendCellEvent(event, projectPath, db);

      // Would need a getCommentById function in projections
      // For now, return a placeholder
      return {
        id: commentId,
        cell_id: "",
        author: updated_by,
        body: newBody,
        parent_id: null,
        created_at: Date.now(),
        updated_at: event.timestamp,
      };
    },

    async deleteComment(projectKeyParam, commentId, deleted_by, options?, projectPath?) {
      const event: CellEvent = {
        type: "cell_comment_deleted",
        project_key: projectKeyParam,
        cell_id: "", // Not needed for comment delete
        timestamp: Date.now(),
        comment_id: commentId,
        deleted_by,
        reason: options?.reason || null,
      } as any;

      await appendCellEvent(event, projectPath, db);
    },

    async getComments(projectKeyParam, cellId, projectPath?) {
      return getComments(db, projectKeyParam, cellId);
    },

    // ============================================================================
    // Epic Operations
    // ============================================================================

    async addChildToEpic(projectKeyParam, epicId, childId, options?, projectPath?) {
      const event: CellEvent = {
        type: "cell_epic_child_added",
        project_key: projectKeyParam,
        cell_id: epicId,
        timestamp: Date.now(),
        child_id: childId,
        child_index: options?.child_index || null,
        added_by: options?.added_by || null,
      } as any;

      await appendCellEvent(event, projectPath, db);
    },

    async removeChildFromEpic(projectKeyParam, epicId, childId, options?, projectPath?) {
      const event: CellEvent = {
        type: "cell_epic_child_removed",
        project_key: projectKeyParam,
        cell_id: epicId,
        timestamp: Date.now(),
        child_id: childId,
        reason: options?.reason || null,
        removed_by: options?.removed_by || null,
      } as any;

      await appendCellEvent(event, projectPath, db);
    },

    async getEpicChildren(projectKeyParam, epicId, projectPath?) {
      return queryCells(db, projectKeyParam, { parent_id: epicId });
    },

    async isEpicClosureEligible(projectKeyParam, epicId, projectPath?) {
      const children = await queryCells(db, projectKeyParam, { parent_id: epicId });
      return children.every((child) => child.status === "closed");
    },
  };
}
