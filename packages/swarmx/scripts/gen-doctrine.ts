/**
 * Generates the `/swarmx` state table from the code's own tables.
 *
 * The command is doctrine: it must not invent a lifecycle. Every row is derived
 * from `derivedCellStatus` (which ledger states surface as which derived status)
 * and `nextActionsForUnit` (the tool that moves a unit forward). `bun run
 * doctrine:gen` rewrites the block between the two markers in place; the test
 * compares the committed block with `renderStateTable()`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { derivedCellStatus, type DerivedStatus } from "../src/workunit/derived-status";
import { nextActionsForUnit } from "../src/workunit/next-actions";
import type { WorkUnitState } from "../src/workunit/schema";

export const START_MARKER = "<!-- BEGIN GENERATED: state-table -->";
export const END_MARKER = "<!-- END GENERATED: state-table -->";

/** Every ledger state, in lifecycle order (the grouping is computed, not asserted). */
const ALL_STATES: readonly WorkUnitState[] = [
  "RESERVED",
  "BOUND",
  "SUBMITTED",
  "IN_REVIEW",
  "APPROVED",
  "PUBLISHING",
  "RETURNING",
  "DONE",
  "CHANGES_REQUESTED",
  "REJECTED",
  "CANCELLED",
  "ABANDONED",
  "REVOKED",
  "FAILED",
];

/** The derived statuses, in the order a mission reads them. */
export const DERIVED_ORDER: readonly DerivedStatus[] = [
  "not_started",
  "running",
  "in_review",
  "finalizing",
  "needs_changes",
  "done",
  "failed",
  "blocked_by",
];

/** Rows with no unit: the action comes from the doctrine, not from a ledger state. */
const UNITLESS_ACTIONS: Record<"not_started" | "blocked_by", readonly string[]> = {
  not_started: ["subagent"],
  blocked_by: ["swarm_waive_dependency"],
};

/** Ledger states whose unit surfaces as the given derived status. */
function statesFor(status: DerivedStatus): readonly WorkUnitState[] {
  return ALL_STATES.filter(
    (state) => derivedCellStatus({ hiveStatus: null, unit: { state }, blockedBy: [] }) === status,
  );
}

/** Distinct tools `nextActionsForUnit` offers for every state of a derived status. */
function actionsFor(status: DerivedStatus): readonly string[] {
  if (status === "not_started" || status === "blocked_by") return UNITLESS_ACTIONS[status];
  const tools = new Set<string>();
  for (const state of statesFor(status)) {
    const actions = nextActionsForUnit({ id: "unit:doctrine", state, cell_id: null }, []);
    for (const action of actions) tools.add(action.tool);
  }
  return [...tools];
}

/** The Markdown table that lives between the two markers. */
export function renderStateTable(): string {
  const rows = DERIVED_ORDER.map((status) => {
    const states = statesFor(status);
    const ledger = states.length === 0 ? "aucun unit" : states.map((state) => `\`${state}\``).join(" · ");
    const actions = actionsFor(status);
    const action = actions.length === 0 ? "—" : actions.map((name) => `\`${name}\``).join(" · ");
    return `| \`${status}\` | ${ledger} | ${action} |`;
  });
  return ["| Statut dérivé | États du ledger | Prochaine action |", "|---|---|---|", ...rows].join("\n");
}

/** Replaces the generated block in a command body; throws when the markers are gone. */
export function rewriteCommand(source: string): string {
  const start = source.indexOf(START_MARKER);
  const end = source.indexOf(END_MARKER);
  if (start < 0 || end < start) {
    throw new Error(`state-table markers missing from the /swarmx command`);
  }
  return `${source.slice(0, start + START_MARKER.length)}\n${renderStateTable()}\n${source.slice(end)}`;
}

if (import.meta.main) {
  const path = join(import.meta.dir, "..", "assets", "commands", "swarmx.md");
  writeFileSync(path, rewriteCommand(readFileSync(path, "utf8")));
  console.log(`doctrine:gen — state table written to ${path}`);
}
