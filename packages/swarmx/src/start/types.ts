/**
 * Structured shapes shared by the `swarm_start_mission` pipeline (Lot 3).
 *
 * `CellSpec` is the coordinator-authored description of one cell; it is stored
 * verbatim in `swarmx_cell_specs.spec_json` and rendered into the worker prompt.
 * Validation rules live in `rules.ts` (Task 17) and never here.
 */

export type CellKind = "work" | "research" | "audit" | "publish";

export interface Acceptance {
  tests?: boolean;
  build?: boolean;
  lint?: boolean;
  files?: string[];
  run?: { command: string; expect: string }[];
  criteria?: string;
}

export interface CellSpec {
  key: string;
  title: string;
  description: string;
  files: string[];
  depends_on: string[];
  agent?: string;
  tier?: "fast" | "medium" | "heavy";
  kind: CellKind;
  complexity?: 1 | 2 | 3 | 4 | 5;
  acceptance?: Acceptance;
  verification?: "trust-receipt" | "rerun";
}

export type ViolationCode =
  | "invalid_input"
  | "no_cells"
  | "duplicate_key"
  | "bad_key"
  | "unknown_dependency"
  | "forward_dependency"
  | "file_conflict"
  | "empty_files"
  | "bad_complexity"
  | "budget_exceeded"
  | "acceptance_command_not_allowed"
  | "agent_swarm_tools_denied"
  | "agent_not_dispatchable"
  | "plan_import";

export interface Violation {
  code: ViolationCode;
  cells: string[];
  message: string;
}

export interface StartFlags {
  fast: boolean;
  auto: boolean;
  confirmOnly: boolean;
  grill: boolean;
  acceptRisk: boolean;
  jiraKey?: string;
  maxSpawns?: number;
  maxIterations?: number;
}
