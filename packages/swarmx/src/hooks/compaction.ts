/**
 * Compaction hook: a read-only projection of the mission pushed as facts.
 *
 * `event.result` is deliberately never assigned — doing so would skip the host
 * model compaction. Any failure is a silent no-op (never a throw, never a log:
 * the state may contain user data).
 */
import { buildCompactionContribution } from "../compaction";
import type { SwarmxRuntime } from "../types";
import { getMission, listUnits } from "../workunit/mission";
import { projectMission, selectMissionOrphanCandidates } from "../workunit/projection";

/** Structural view of the host compaction event the hook mutates. */
export interface CompactionEventLike {
  sessionID: string;
  system: Array<{ type: "text"; text: string }>;
}

export async function pushCompactionContribution(
  event: CompactionEventLike,
  runtime: SwarmxRuntime,
  projectID: string,
): Promise<void> {
  try {
    const native = runtime.workUnit;
    // The WorkUnit ledger owns mission state; the legacy KV documents are
    // migration-only and must never feed the live compaction text.
    if (native === undefined) return;
    // Projected MissionState + loadCells; the orphan count is display-only.
    const row = await getMission(native.db, projectID, event.sessionID);
    if (row === null) return;
    const units = await listUnits(native.db, row.id);
    const state = projectMission({ mission: row, units, assignments: [] });
    const cells = state.active ? await native.store.loadCells(projectID, event.sessionID) : [];
    const contribution = buildCompactionContribution(state, {
      cells,
      pendingOrphans: selectMissionOrphanCandidates({
        units,
        now: runtime.now?.() ?? Date.now(),
        orphanGraceMs: runtime.orphanGraceMs ?? 0,
      }).length,
    });
    if (contribution !== undefined) event.system.push({ type: "text", text: contribution });
  } catch {
    // swarmx: intentional-swallow a compaction hook must never fail the host request, and the projection may contain user data.
  }
}
