/**
 * `swarm_start_mission` — one call that validates a coordinator-authored cell
 * plan, drafts it, and (on confirmation, or under `--auto` when risk-free)
 * creates the epic, cells, mission and frozen specs in-process.
 *
 * The tool owns no state of its own: the draft lives in
 * `swarmx_mission_drafts` (one per project and session), creation is idempotent
 * through `createMissionFromDraft`, and confirmation is the draft hash so a
 * stale coordinator cannot create a mission from a plan the user never saw.
 */
import { readFile } from "node:fs/promises";

import { missionDraftHash, type MissionDraft } from "./create.js";
import { parseStartFlags } from "./flags.js";
import { confirmDraft } from "./mission-confirm.js";
import {
  TOOL,
  createFromDraft,
  emptyOutput,
  loadRoster,
  resolveAgents,
  type StartMissionInput,
  type StartMissionOutput,
} from "./mission-create.js";
import { invalid, normalizeCells } from "./mission-cells.js";
import { importPlan } from "./plan-import.js";
import { realPreflightPorts, runPreflight, type PreflightPorts } from "./preflight.js";
import { promptReferenceMode } from "./prompt.js";
import { planBudget, validateCellSpecs } from "./rules.js";
import type { CellSpec, StartFlags, Violation } from "./types.js";
import { asProjectPath } from "../project-path.js";
import { LocalToolError, type SwarmxRuntime, type ToolExecuteContextLike } from "../types.js";
import { saveDraft } from "../workunit/drafts.js";
import { getMission } from "../workunit/mission.js";

export type { StartMissionCell, StartMissionInput, StartMissionOutput } from "./mission-create.js";

export interface StartMissionOptions {
  preflightPorts?: PreflightPorts;
  readTextFile?: (path: string) => Promise<string>;
  now?: () => number;
  /** Overrides `promptReferenceMode()` (tests only). */
  referenceMode?: boolean;
}

function deriveMode(explicit: StartMissionInput["mode"], cells: readonly CellSpec[], violations: Violation[]): "audit" | "dev" {
  if (explicit === "audit" || explicit === "dev") return explicit;
  if (cells.length > 0 && cells.every((cell) => cell.kind !== "work")) return "audit";
  if (violations.some((violation) => violation.code === "invalid_input")) return "dev";
  return cells.some((cell) => cell.kind === "work") ? "dev" : "audit";
}

export async function handleStartMission(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: StartMissionInput,
  options: StartMissionOptions = {},
): Promise<StartMissionOutput> {
  const workUnit = runtime.workUnit;
  const project = runtime.projectID;
  const sessionId = context.sessionID ?? runtime.sessionID;
  if (workUnit === undefined || typeof project !== "string" || project.length === 0) {
    throw new LocalToolError(TOOL, "runtime_unavailable", "WorkUnit runtime or project id is not wired");
  }
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw new LocalToolError(TOOL, "runtime_unavailable", "no session id is available for the draft");
  }
  const projectPath = typeof runtime.projectPath === "string" ? asProjectPath(runtime.projectPath) : undefined;
  if (projectPath === undefined) {
    throw new LocalToolError(TOOL, "runtime_unavailable", "the Caller must bind a project path");
  }

  const db = workUnit.db;
  const referenceMode = options.referenceMode ?? promptReferenceMode();
  const now = options.now ?? (() => Date.now());
  const readText = options.readTextFile ?? ((path: string) => readFile(path, "utf8"));
  const ports = options.preflightPorts ?? realPreflightPorts();

  // 1. Confirmation — check the stored draft, or complete an already-created mission.
  const confirmed = await confirmDraft(
    { runtime, db, project, sessionId, projectPath, referenceMode },
    input,
  );
  if (confirmed !== null) return confirmed;

  // 2. Fresh draft.
  const rawArgs = typeof input.raw_args === "string" ? input.raw_args : "";
  const parsed = parseStartFlags(rawArgs);
  const violations: Violation[] = [];
  for (const error of parsed.errors) violations.push(invalid(error));

  if (parsed.flags.grill) {
    return {
      ...emptyOutput("needs_confirmation", "--grill: interview the user one question at a time before drafting"),
      next_actions: [
        { tool: "question", args: { question: "What outcome tells you this mission succeeded?" }, why: "--grill runs the interview before the draft." },
        { tool: TOOL, why: "Call again without --grill once the interview is done." },
      ],
    };
  }

  let task = typeof input.task === "string" ? input.task.trim() : "";
  let rawCells: readonly unknown[] | undefined = input.cells;

  if (rawCells === undefined && typeof input.plan_path === "string" && input.plan_path.trim().length > 0) {
    try {
      const markdown = await readText(input.plan_path);
      const imported = importPlan(markdown);
      if ("error" in imported) {
        violations.push({ code: "plan_import", cells: [], message: imported.error });
      } else {
        rawCells = imported.cells;
        if (task.length === 0 && imported.task !== undefined) task = imported.task.trim();
      }
    } catch (error) {
      violations.push({
        code: "plan_import",
        cells: [],
        message: `cannot read plan ${input.plan_path}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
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

  const semantic = validateCellSpecs(cells);
  violations.push(...semantic);

  if (input.mode !== undefined && input.mode !== "audit" && input.mode !== "dev") {
    violations.push(invalid("mode must be audit or dev"));
  }
  const mode = deriveMode(input.mode, cells, violations);

  const roster = await loadRoster(runtime);
  const { agents, unresolved } = resolveAgents(cells, roster, undefined);

  const acceptRisk = parsed.flags.auto ? parsed.flags.acceptRisk : input.accept_risk === true || parsed.flags.acceptRisk;
  const { plan: budget, violations: budgetViolations } = planBudget({
    cells,
    resolvedAgents: agents as Record<string, string | null>,
    mode,
    maxSpawns: parsed.flags.maxSpawns,
    maxIterations: parsed.flags.maxIterations,
    acceptRisk,
  });
  violations.push(...budgetViolations);

  const preflight = await runPreflight(
    {
      root: projectPath,
      cells,
      allowDirty: input.allow_dirty === true,
      dirtyReason: input.dirty_reason,
    },
    ports,
  );
  const blocking = preflight.filter((check) => !check.ok && check.severity === "block");
  const warnings = [...budget.warnings];
  for (const check of preflight) {
    if (!check.ok && check.severity === "warn") warnings.push(`${check.name}: ${check.detail}`);
  }

  if (blocking.length > 0 || violations.length > 0) {
    return {
      status: "invalid",
      violations,
      warnings,
      budget,
      preflight,
      summary:
        blocking.length > 0
          ? `invalid: ${blocking.map((check) => check.name).join(", ")} blocked the draft; nothing was stored.`
          : `invalid: ${violations.length} violation(s); nothing was stored.`,
      next_actions: [],
    };
  }

  const openMission = await getMission(db, project, sessionId);
  if (openMission !== null && (openMission.state === "OPEN" || openMission.state === "CLOSING")) {
    return {
      ...emptyOutput(
        "invalid",
        `the session already has an ${openMission.state} mission (${openMission.mission_id}); finish it before starting another.`,
      ),
      warnings,
      budget,
      preflight,
      next_actions: [
        { tool: "swarm_mission_status", why: "Inspect the live mission before replacing it." },
        { tool: "swarm_finish", args: { abandon: true }, why: "Abandon the live mission, then start the new one." },
      ],
    };
  }

  const flags: StartFlags = {
    ...parsed.flags,
    ...(parsed.flags.jiraKey === undefined && typeof input.jira_key === "string"
      ? { jiraKey: input.jira_key }
      : {}),
  };
  const draft: MissionDraft = {
    task,
    mode,
    flags,
    ...(flags.jiraKey === undefined ? {} : { jiraKey: flags.jiraKey }),
    cells,
    maxSpawns: budget.maxSpawns,
    perCellIterations: budget.perCellIterations,
  };
  const hash = missionDraftHash(draft);

  if (unresolved.length > 0) {
    await saveDraft(db, { project, sessionId, hash, draft, createdAt: now() });
    return {
      status: "needs_decisions",
      hash,
      violations: [],
      warnings,
      budget,
      preflight,
      cells: cells.map((cell) => ({ key: cell.key, agent: agents[cell.key] ?? null, kind: cell.kind })),
      summary: `cannot resolve an agent for ${unresolved.join(", ")}; decide each before confirming ${hash}.`,
      next_actions: [
        {
          tool: TOOL,
          args: { confirm: hash },
          why: "Confirm with decisions: { <cell>: { agent, reason } } for each unresolved cell.",
        },
      ],
    };
  }

  if (parsed.flags.auto) {
    return createFromDraft(runtime, projectPath, project, sessionId, draft, agents, db, referenceMode, warnings);
  }

  await saveDraft(db, { project, sessionId, hash, draft, createdAt: now() });
  return {
    status: "needs_confirmation",
    hash,
    violations: [],
    warnings,
    budget,
    preflight,
    cells: cells.map((cell) => ({ key: cell.key, agent: agents[cell.key] ?? null, kind: cell.kind })),
    summary: `Draft ${hash} is valid (${cells.length} cells, mode ${mode}); confirm it to create the mission.`,
    next_actions: [
      {
        tool: TOOL,
        args: { confirm: hash },
        why: "Confirmation creates the epic, cells and mission; nothing exists yet.",
      },
    ],
  };
}
