/**
 * The fresh-draft path of `swarm_start_mission`, split into a build step and a
 * persist step.
 *
 * `buildDraft` is read-only with two exceptions: it saves the draft when an
 * agent stays unresolved (so the confirmation path has a hash to work with) and
 * nothing else. It runs, in this exact order: flag parsing, `--grill`, plan
 * import, normalization, `no_cells` (suppressed by `plan_import`), semantic
 * validation, mode, budget, preflight (always, even after violations), the
 * invalid refusal, the OPEN-mission refusal, then draft creation and the
 * unresolved-agent decision point.
 *
 * `persistDraft` is the write step: `--auto` creates, every other flag set
 * saves the draft and returns `needs_confirmation`. `--fast` alone never
 * creates, `--confirm-only` stays a no-op, and the fresh path ignores
 * `input.decisions` — only the confirmation path reads those.
 *
 * Status precedence is contract (review focus 2): `invalid` > `needs_decisions`
 * > `needs_confirmation`.
 */
import type { MissionDraft } from "./create.js";
import { missionDraftHash } from "./create.js";
import { parseStartFlags } from "./flags.js";
import {
  TOOL,
  createFromDraft,
  loadRoster,
  resolveAgents,
  workerPermissionViolations,
  type MissionToolDeps,
  type StartMissionCell,
  type StartMissionInput,
  type StartMissionOutput,
} from "./mission-create.js";
import {
  cellTableRows,
  invalid,
  normalizeCells,
  renderCellTable,
  renderCellWaves,
} from "./mission-cells.js";
import { importPlan } from "./plan-import.js";
import type { PreflightCheck, PreflightPorts } from "./preflight.js";
import { environmentNextActionText, environmentNextActions, runPreflight } from "./preflight.js";
import { redact } from "../cli/redact.js";
import type { BudgetPlan } from "./rules.js";
import { planBudget, validateCellSpecs } from "./rules.js";
import type { CellSpec, StartFlags, Violation } from "./types.js";
import type { NextAction } from "../workunit/next-actions.js";
import { saveDraft } from "../workunit/drafts.js";
import { getMission } from "../workunit/mission.js";
import { emitDecision } from "../session-events.js";

/** The draft path needs the injected ports and clock the tool options carry. */
export interface DraftToolDeps extends MissionToolDeps {
  ports: PreflightPorts;
  readText: (path: string) => Promise<string>;
  now: () => number;
}

/** A build that stops before a draft exists; `draftOutput` turns it into a reply. */
export interface DraftRefusal {
  status: "invalid" | "needs_confirmation" | "needs_decisions";
  violations: Violation[];
  warnings: string[];
  budget?: BudgetPlan;
  preflight?: PreflightCheck[];
  cells?: StartMissionCell[];
  hash?: string;
  summary: string;
  next_actions: NextAction[];
}

/** A validated draft that has not been persisted yet. */
export interface DraftReady {
  status: "ready";
  draft: MissionDraft;
  flags: StartFlags;
  hash: string;
  createdAt: number;
  agents: Record<string, string>;
  cells: StartMissionCell[];
  warnings: string[];
  budget: BudgetPlan;
  preflight: PreflightCheck[];
}

export type DraftBuild = DraftRefusal | DraftReady;

function deriveMode(explicit: StartMissionInput["mode"], cells: readonly CellSpec[], violations: Violation[]): "audit" | "dev" {
  if (explicit === "audit" || explicit === "dev") return explicit;
  if (cells.length > 0 && cells.every((cell) => cell.kind !== "work")) return "audit";
  if (violations.some((violation) => violation.code === "invalid_input")) return "dev";
  return cells.some((cell) => cell.kind === "work") ? "dev" : "audit";
}

/** Converts a refusal into the tool reply, only setting the fields it carries. */
export function draftOutput(refusal: DraftRefusal): StartMissionOutput {
  const output: StartMissionOutput = {
    status: refusal.status,
    violations: refusal.violations,
    warnings: refusal.warnings,
    summary: refusal.summary,
    next_actions: refusal.next_actions,
  };
  if (refusal.budget !== undefined) output.budget = refusal.budget;
  if (refusal.preflight !== undefined) output.preflight = refusal.preflight;
  if (refusal.cells !== undefined) output.cells = refusal.cells;
  if (refusal.hash !== undefined) output.hash = refusal.hash;
  return output;
}

async function importedCells(deps: DraftToolDeps, input: StartMissionInput, violations: Violation[]): Promise<{ rawCells?: readonly unknown[]; task: string }> {
  if (typeof input.plan_path !== "string" || input.plan_path.trim().length === 0) {
    return { task: "" };
  }
  try {
    const imported = importPlan(await deps.readText(input.plan_path));
    if ("error" in imported) {
      violations.push({ code: "plan_import", cells: [], message: imported.error });
      return { task: "" };
    }
    return { rawCells: imported.cells, task: imported.task?.trim() ?? "" };
  } catch (error) {
    violations.push({
      code: "plan_import",
      cells: [],
      message: `cannot read plan ${input.plan_path}: ${error instanceof Error ? error.message : String(error)}`,
    });
    return { task: "" };
  }
}

/**
 * Reads the coordinator's inputs into a task and cells, or violations.
 * Plan import and normalization live here so `buildDraft` stays a sequence.
 */
async function collectDraftInputs(
  deps: DraftToolDeps,
  input: StartMissionInput,
  parsed: ReturnType<typeof parseStartFlags>,
  violations: Violation[],
): Promise<{ task: string; cells: CellSpec[] }> {
  let task = typeof input.task === "string" ? input.task.trim() : "";
  let rawCells: readonly unknown[] | undefined = input.cells;
  if (rawCells === undefined) {
    const imported = await importedCells(deps, input, violations);
    rawCells = imported.rawCells;
    if (task.length === 0) task = imported.task;
  }
  if (task.length === 0) task = parsed.task.trim();

  let cells: CellSpec[] = [];
  if (rawCells !== undefined) {
    const normalized = normalizeCells(rawCells);
    if ("violations" in normalized) violations.push(...normalized.violations);
    else cells = normalized.cells;
  }
  if (cells.length === 0 && !violations.some((violation) => violation.code === "plan_import")) {
    violations.push({ code: "no_cells", cells: [], message: "the mission has no cells" });
  }
  return { task, cells };
}

interface DraftAssessment {
  readonly mode: MissionDraft["mode"];
  readonly agents: Awaited<ReturnType<typeof resolveAgents>>["agents"];
  readonly unresolved: string[];
  readonly budget: BudgetPlan;
  readonly warnings: string[];
  readonly preflight: PreflightCheck[];
  readonly blocking: PreflightCheck[];
}

/** Validation, mode, roster, budget and preflight: everything the refusals need. */
async function assessDraft(
  deps: DraftToolDeps,
  input: StartMissionInput,
  parsed: ReturnType<typeof parseStartFlags>,
  cells: CellSpec[],
  violations: Violation[],
): Promise<DraftAssessment> {
  violations.push(...validateCellSpecs(cells));
  if (input.mode !== undefined && input.mode !== "audit" && input.mode !== "dev") {
    violations.push(invalid("mode must be audit or dev"));
  }
  const mode = deriveMode(input.mode, cells, violations);
  const roster = await loadRoster(deps.runtime);
  const { agents, unresolved } = resolveAgents(cells, roster, undefined);
  violations.push(...workerPermissionViolations(agents, roster));
  const acceptRisk = parsed.flags.auto ? parsed.flags.acceptRisk : input.accept_risk === true || parsed.flags.acceptRisk;
  const { plan: budget, violations: budgetViolations } = planBudget({
    cells,
    resolvedAgents: agents,
    mode,
    maxSpawns: parsed.flags.maxSpawns,
    maxIterations: parsed.flags.maxIterations,
    acceptRisk,
  });
  violations.push(...budgetViolations);

  const preflight = (
    await runPreflight(
      {
        root: deps.projectPath,
        cells,
        allowDirty: input.allow_dirty === true,
        dirtyReason: input.dirty_reason,
      },
      deps.ports,
    )
  ).map((entry) => ({ ...entry, detail: redact(entry.detail) }));
  const blocking = preflight.filter((check) => !check.ok && check.severity === "block");
  const warnings = [...budget.warnings];
  for (const check of preflight) {
    if (!check.ok && check.severity === "warn") warnings.push(`${check.name}: ${check.detail}`);
  }
  return { mode, agents, unresolved, budget, warnings, preflight, blocking };
}

function invalidRefusal(
  deps: DraftToolDeps,
  violations: Violation[],
  assessed: DraftAssessment,
): DraftRefusal | null {
  if (assessed.blocking.length === 0 && violations.length === 0) return null;
  if (assessed.blocking.length === 0) {
    return {
      status: "invalid",
      violations,
      warnings: assessed.warnings,
      budget: assessed.budget,
      preflight: assessed.preflight,
      summary: `invalid: ${violations.length} violation(s); nothing was stored.`,
      next_actions: [],
    };
  }
  const blockedNames = assessed.blocking.map((check) => check.name);
  const nextActions = environmentNextActions();
  const nextAction = environmentNextActionText(blockedNames);
  emitDecision(deps.runtime.sessionEvents, {
    sessionID: deps.sessionId,
    decisionType: "dispatch_refused",
    code: "environment_blocked",
    payload: {
      source: "swarm_start_mission",
      reason_code: "environment_blocked",
      blocked: blockedNames,
      next_action: nextAction,
      next_actions: nextActions,
    },
  });
  return {
    status: "invalid",
    violations,
    warnings: assessed.warnings,
    budget: assessed.budget,
    preflight: assessed.preflight,
    summary: `invalid: ${blockedNames.join(", ")} blocked the draft; nothing was stored. ${nextAction}`,
    next_actions: nextActions,
  };
}

async function openMissionRefusal(deps: DraftToolDeps, assessed: DraftAssessment): Promise<DraftRefusal | null> {
  const openMission = await getMission(deps.db, deps.project, deps.sessionId);
  if (openMission === null || (openMission.state !== "OPEN" && openMission.state !== "CLOSING")) return null;
  return {
    status: "invalid",
    violations: [],
    warnings: assessed.warnings,
    budget: assessed.budget,
    preflight: assessed.preflight,
    summary: `the session already has an ${openMission.state} mission (${openMission.mission_id}); finish it before starting another.`,
    next_actions: [
      { tool: "swarm_mission_status", why: "Inspect the live mission before replacing it." },
      { tool: "swarm_finish", args: { abandon: true }, why: "Abandon the live mission, then start the new one." },
    ],
  };
}

async function finalizeDraft(
  deps: DraftToolDeps,
  input: StartMissionInput,
  parsed: ReturnType<typeof parseStartFlags>,
  task: string,
  cells: CellSpec[],
  assessed: DraftAssessment,
): Promise<DraftBuild> {
  const flags: StartFlags = {
    ...parsed.flags,
    ...(parsed.flags.jiraKey === undefined && typeof input.jira_key === "string"
      ? { jiraKey: input.jira_key }
      : {}),
  };
  const draft: MissionDraft = {
    task,
    mode: assessed.mode,
    flags,
    ...(flags.jiraKey === undefined ? {} : { jiraKey: flags.jiraKey }),
    cells,
    maxSpawns: assessed.budget.maxSpawns,
    perCellIterations: assessed.budget.perCellIterations,
  };
  const hash = missionDraftHash(draft);
  const createdAt = deps.now();
  const cellView = cellTableRows(cells, assessed.agents);

  if (assessed.unresolved.length > 0) {
    await saveDraft(deps.db, { project: deps.project, sessionId: deps.sessionId, hash, draft, createdAt });
    emitDecision(deps.runtime.sessionEvents, {
      sessionID: deps.sessionId,
      decisionType: "mission_drafted",
      payload: {
        project: deps.project,
        hash,
        cells: draft.cells.length,
        mode: draft.mode,
        unresolved: assessed.unresolved.length,
        unresolved_cells: assessed.unresolved.slice(0, 20),
        cell_keys: draft.cells.map((cell) => cell.key).slice(0, 50),
      },
    });
    return {
      status: "needs_decisions",
      hash,
      violations: [],
      warnings: assessed.warnings,
      budget: assessed.budget,
      preflight: assessed.preflight,
      cells: cellView,
      summary: [
        `cannot resolve an agent for ${assessed.unresolved.join(", ")}; decide each before confirming ${hash}.`,
        "",
        renderCellTable(cellView),
        "",
        renderCellWaves(cellView),
        "",
        "STOP : réponds go/ok après avoir vérifié le tableau, ou précise les décisions.",
      ].join("\n"),
      next_actions: [
        {
          tool: TOOL,
          args: { confirm: hash },
          why: "Confirm with decisions: { <cell>: { agent, reason } } for each unresolved cell.",
        },
      ],
    };
  }

  return {
    status: "ready",
    draft,
    flags,
    hash,
    createdAt,
    agents: assessed.agents,
    cells: cellView,
    warnings: assessed.warnings,
    budget: assessed.budget,
    preflight: assessed.preflight,
  };
}

export async function buildDraft(deps: DraftToolDeps, input: StartMissionInput): Promise<DraftBuild> {
  const parsed = parseStartFlags(typeof input.raw_args === "string" ? input.raw_args : "");
  const violations: Violation[] = parsed.errors.map((error) => invalid(error));

  if (parsed.flags.grill) {
    return {
      status: "needs_confirmation",
      violations: [],
      warnings: [],
      summary: "--grill: interview the user one question at a time before drafting",
      next_actions: [
        { tool: "question", args: { question: "What outcome tells you this mission succeeded?" }, why: "--grill runs the interview before the draft." },
        { tool: TOOL, why: "Call again without --grill once the interview is done." },
      ],
    };
  }

  const { task, cells } = await collectDraftInputs(deps, input, parsed, violations);
  const assessed = await assessDraft(deps, input, parsed, cells, violations);
  const refused = invalidRefusal(deps, violations, assessed);
  if (refused !== null) return refused;
  const blocked = await openMissionRefusal(deps, assessed);
  if (blocked !== null) return blocked;
  return finalizeDraft(deps, input, parsed, task, cells, assessed);
}

/** Persists a ready draft: `--auto` creates it, anything else asks first. */
export async function persistDraft(
  deps: MissionToolDeps,
  draft: MissionDraft,
  flags: StartFlags,
  outcome: DraftReady,
): Promise<StartMissionOutput> {
  if (flags.auto) {
    return createFromDraft(
      deps.runtime,
      deps.projectPath,
      deps.project,
      deps.sessionId,
      draft,
      outcome.agents,
      deps.db,
      deps.referenceMode,
      outcome.warnings,
    );
  }

  await saveDraft(deps.db, {
    project: deps.project,
    sessionId: deps.sessionId,
    hash: outcome.hash,
    draft,
    createdAt: outcome.createdAt,
  });
  emitDecision(deps.runtime.sessionEvents, {
    sessionID: deps.sessionId,
    decisionType: "mission_drafted",
    payload: {
      project: deps.project,
      hash: outcome.hash,
      cells: draft.cells.length,
      mode: draft.mode,
      cell_keys: draft.cells.map((cell) => cell.key).slice(0, 50),
    },
  });
  return {
    status: "needs_confirmation",
    hash: outcome.hash,
    violations: [],
    warnings: outcome.warnings,
    budget: outcome.budget,
    preflight: outcome.preflight,
    cells: outcome.cells,
    summary: [
      `Draft ${outcome.hash} is valid (${draft.cells.length} cells, mode ${draft.mode}); confirm it to create the mission.`,
      "",
      renderCellTable(outcome.cells),
      "",
      renderCellWaves(outcome.cells),
      "",
      "STOP : réponds go/ok pour confirmer, ou précise les changements.",
      `Confirm with swarm_start_mission({ confirm: "${outcome.hash}" })`,
    ].join("\n"),
    next_actions: [
      {
        tool: TOOL,
        args: { confirm: outcome.hash },
        why: "Confirmation creates the epic, cells and mission; nothing exists yet.",
      },
    ],
  };
}
