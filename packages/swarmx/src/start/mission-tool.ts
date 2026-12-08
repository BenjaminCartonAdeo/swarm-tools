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

import type { DatabaseAdapter } from "swarm-mail";

import { createMissionFromDraft, missionDraftHash, type MissionDraft, type CreatedMission } from "./create.js";
import { parseStartFlags } from "./flags.js";
import { importPlan } from "./plan-import.js";
import { realPreflightPorts, runPreflight, type PreflightCheck, type PreflightPorts } from "./preflight.js";
import { cellMarker, promptReferenceMode } from "./prompt.js";
import { planBudget, validateCellSpecs } from "./rules.js";
import type { BudgetPlan } from "./rules.js";
import type { CellKind, CellSpec, StartFlags, Violation } from "./types.js";
import { asProjectPath, type ProjectPath } from "../project-path.js";
import { resolveAgent, type RosterAgent } from "../roster.js";
import { LocalToolError, type DispatchAgentInfo, type SwarmxRuntime, type ToolExecuteContextLike } from "../types.js";
import { deleteDraft, loadDraft, saveDraft } from "../workunit/drafts.js";
import { MissionConflictError, getMission } from "../workunit/mission.js";
import type { Mission } from "../workunit/schema.js";
import { listCellSpecs, loadCellSpec } from "../workunit/specs.js";
import type { NextAction } from "../workunit/next-actions.js";

export interface StartMissionInput {
  raw_args?: string;
  task?: string;
  cells?: readonly CellSpec[];
  plan_path?: string;
  jira_key?: string;
  allow_dirty?: boolean;
  dirty_reason?: string;
  mode?: "audit" | "dev";
  confirm?: string;
  accept_risk?: boolean;
  decisions?: Record<string, { agent: string; reason: string }>;
}

export interface StartMissionCell {
  key: string;
  cell_id?: string;
  agent: string | null;
  kind: CellKind;
}

export interface StartMissionOutput {
  status: "invalid" | "needs_confirmation" | "needs_decisions" | "created" | "stale_draft";
  hash?: string;
  violations: Violation[];
  warnings: string[];
  budget?: BudgetPlan;
  preflight?: PreflightCheck[];
  cells?: StartMissionCell[];
  mission?: { mission_id: string; epic_id: string };
  summary: string;
  next_actions: NextAction[];
}

export interface StartMissionOptions {
  preflightPorts?: PreflightPorts;
  readTextFile?: (path: string) => Promise<string>;
  now?: () => number;
  /** Overrides `promptReferenceMode()` (tests only). */
  referenceMode?: boolean;
}

const TOOL = "swarm_start_mission";
const KINDS: ReadonlySet<string> = new Set(["work", "research", "audit", "publish"]);

function invalid(message: string, cells: string[] = []): Violation {
  return { code: "invalid_input", cells, message };
}

function emptyOutput(status: StartMissionOutput["status"], summary: string): StartMissionOutput {
  return { status, violations: [], warnings: [], summary, next_actions: [] };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringArray(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) return null;
  return value as string[];
}

/** Structural normalization: hostile shapes become `invalid_input` violations. */
function normalizeCells(raw: readonly unknown[]): { cells: CellSpec[] } | { violations: Violation[] } {
  const cells: CellSpec[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = asRecord(raw[index]);
    if (entry === null) return { violations: [invalid(`cells[${index}] must be an object`)] };
    const key = entry["key"];
    const title = entry["title"];
    const description = entry["description"];
    if (typeof key !== "string" || key.trim().length === 0) {
      return { violations: [invalid(`cells[${index}].key must be a non-empty string`)] };
    }
    if (typeof title !== "string" || title.trim().length === 0) {
      return { violations: [invalid(`cells[${index}].title must be a non-empty string`, [key])] };
    }
    if (typeof description !== "string") {
      return { violations: [invalid(`cells[${index}].description must be a string`, [key])] };
    }
    const files = stringArray(entry["files"]);
    const dependsOn = stringArray(entry["depends_on"]);
    if (files === null) return { violations: [invalid(`cells[${index}].files must be an array of strings`, [key])] };
    if (dependsOn === null) return { violations: [invalid(`cells[${index}].depends_on must be an array of strings`, [key])] };

    const kind = entry["kind"] ?? "work";
    if (typeof kind !== "string" || !KINDS.has(kind)) {
      return { violations: [invalid(`cells[${index}].kind must be work, research, audit or publish`, [key])] };
    }
    const agent = entry["agent"];
    if (agent !== undefined && (typeof agent !== "string" || agent.trim().length === 0)) {
      return { violations: [invalid(`cells[${index}].agent must be a non-empty string when provided`, [key])] };
    }
    const tier = entry["tier"];
    if (tier !== undefined && tier !== "fast" && tier !== "medium" && tier !== "heavy") {
      return { violations: [invalid(`cells[${index}].tier must be fast, medium or heavy`, [key])] };
    }
    const complexity = entry["complexity"];
    if (complexity !== undefined && ![1, 2, 3, 4, 5].includes(complexity as number)) {
      return { violations: [invalid(`cells[${index}].complexity must be 1-5`, [key])] };
    }
    const verification = entry["verification"];
    if (verification !== undefined && verification !== "trust-receipt" && verification !== "rerun") {
      return { violations: [invalid(`cells[${index}].verification must be trust-receipt or rerun`, [key])] };
    }

    cells.push({
      key: key.trim(),
      title: title.trim(),
      description,
      files,
      depends_on: dependsOn,
      kind: kind as CellKind,
      ...(agent === undefined ? {} : { agent: agent as string }),
      ...(tier === undefined ? {} : { tier: tier as CellSpec["tier"] }),
      ...(complexity === undefined ? {} : { complexity: complexity as CellSpec["complexity"] }),
      ...(verification === undefined ? {} : { verification: verification as CellSpec["verification"] }),
      ...(entry["acceptance"] === undefined
        ? {}
        : { acceptance: entry["acceptance"] as CellSpec["acceptance"] }),
    });
  }
  return { cells };
}

async function loadRoster(runtime: SwarmxRuntime): Promise<readonly RosterAgent[]> {
  const reader = runtime.listAgents;
  if (reader === undefined) return [];
  const listed = await reader();
  // V2 agents API returns either an array or `{data: [...]}`; both are accepted.
  const raw = Array.isArray(listed)
    ? (listed as readonly DispatchAgentInfo[])
    : (listed as { readonly data: readonly DispatchAgentInfo[] }).data;
  return raw.map((agent) => ({
    id: agent.id,
    name: agent.name,
    ...(agent.description === undefined ? {} : { description: agent.description }),
    mode: agent.mode,
    hidden: agent.hidden,
  }));
}

function deriveMode(explicit: StartMissionInput["mode"], cells: readonly CellSpec[], violations: Violation[]): "audit" | "dev" {
  if (explicit === "audit" || explicit === "dev") return explicit;
  if (cells.length > 0 && cells.every((cell) => cell.kind !== "work")) return "audit";
  if (violations.some((violation) => violation.code === "invalid_input")) return "dev";
  return cells.some((cell) => cell.kind === "work") ? "dev" : "audit";
}

function resolveAgents(
  cells: readonly CellSpec[],
  roster: readonly RosterAgent[],
  decisions: Readonly<Record<string, { agent: string; reason: string }>> | undefined,
): { agents: Record<string, string>; unresolved: string[] } {
  const agents: Record<string, string> = {};
  const unresolved: string[] = [];
  for (const cell of cells) {
    const decided = decisions?.[cell.key]?.agent.trim();
    const explicit = cell.agent?.trim();
    const resolved =
      decided !== undefined && decided.length > 0
        ? decided
        : explicit !== undefined && explicit.length > 0
          ? explicit
          : resolveAgent({ title: cell.title, files: cell.files }, roster).agent;
    if (resolved === null || resolved.length === 0) unresolved.push(cell.key);
    else agents[cell.key] = resolved;
  }
  return { agents, unresolved };
}

function words(text: string, limit = 5): string {
  return text.trim().split(/\s+/).slice(0, limit).join(" ") || text.trim();
}

async function dispatchActions(
  db: DatabaseAdapter,
  cells: readonly { cell: CellSpec; cellId: string; agent: string | null }[],
  epicId: string,
  referenceMode: boolean,
): Promise<NextAction[]> {
  const actions: NextAction[] = [];
  for (const { cell, cellId, agent } of cells) {
    if (cell.depends_on.length > 0) continue;
    const prompt = referenceMode
      ? cellMarker(cellId, epicId)
      : ((await loadCellSpec(db, cellId))?.renderedPrompt ?? "");
    actions.push({
      tool: "subagent",
      args: {
        agent: agent ?? "",
        description: words(cell.title),
        prompt,
        cell_id: cellId,
      },
      why: `Dispatch ${cell.key}: its dependencies are empty.`,
    });
  }
  return actions;
}

function createdOutput(
  db: DatabaseAdapter,
  missionId: string,
  epicId: string,
  hash: string,
  cells: readonly { cell: CellSpec; cellId: string; agent: string | null }[],
  referenceMode: boolean,
  warnings: readonly string[],
): StartMissionOutput {
  return {
    status: "created",
    hash,
    violations: [],
    warnings: [...warnings],
    cells: cells.map(({ cell, cellId, agent }) => ({ key: cell.key, cell_id: cellId, agent, kind: cell.kind })),
    mission: { mission_id: missionId, epic_id: epicId },
    summary: `Created mission ${missionId} (${cells.length} cells); ${cells.filter(({ cell }) => cell.depends_on.length === 0).length} ready to dispatch.`,
    next_actions: [],
  };
}

async function createFromDraft(
  runtime: SwarmxRuntime,
  projectPath: ProjectPath,
  project: string,
  sessionId: string,
  draft: MissionDraft,
  agents: Readonly<Record<string, string>>,
  db: DatabaseAdapter,
  referenceMode: boolean,
  warnings: readonly string[],
): Promise<StartMissionOutput> {
  let created: CreatedMission;
  try {
    created = await createMissionFromDraft(runtime, { project, sessionId, projectPath, draft, agents });
  } catch (error) {
    if (error instanceof MissionConflictError) {
      return {
        ...emptyOutput("invalid", `${error.message}; finish or abandon the live mission before starting another.`),
        warnings: [...warnings],
        next_actions: [
          { tool: "swarm_mission_status", why: "Inspect the live mission's units and blockers." },
          { tool: "swarm_finish", args: { abandon: true }, why: "Abandon the live mission before starting a new one." },
        ],
      };
    }
    throw error;
  }

  const byKey = new Map(created.cells.map((entry) => [entry.key, entry]));
  const cells = draft.cells.map((cell) => {
    const entry = byKey.get(cell.key);
    return {
      cell,
      cellId: entry?.cellId ?? "",
      agent: entry !== undefined && entry.agent.trim().length > 0 ? entry.agent : null,
    };
  });
  const output = createdOutput(db, created.missionId, created.epicId, missionDraftHash(draft), cells, referenceMode, warnings);
  output.next_actions = await dispatchActions(db, cells, created.epicId, referenceMode);
  await deleteDraft(db, project, sessionId);
  return output;
}

async function createdFromExisting(
  db: DatabaseAdapter,
  mission: Mission,
  hash: string,
  referenceMode: boolean,
): Promise<StartMissionOutput> {
  const specs = (await listCellSpecs(db, mission.id)).slice().sort((left, right) => left.createdAt - right.createdAt);
  const cells = specs.map((spec) => ({
    cell: spec.spec,
    cellId: spec.cellId,
    agent: spec.spec.agent ?? null,
  }));
  const output = createdOutput(db, mission.mission_id, mission.epic_id ?? "", hash, cells, referenceMode, []);
  output.next_actions = await dispatchActions(db, cells, mission.epic_id ?? "", referenceMode);
  return output;
}

function blankReason(decisions: StartMissionInput["decisions"]): Violation | null {
  if (decisions === undefined) return null;
  const record = asRecord(decisions);
  if (record === null) return invalid("decisions must be an object keyed by cell key");
  for (const [key, value] of Object.entries(record)) {
    const decision = asRecord(value);
    if (decision === null || typeof decision["agent"] !== "string" || decision["agent"].trim().length === 0) {
      return invalid(`decision for "${key}" needs a non-empty agent`, [key]);
    }
    if (typeof decision["reason"] !== "string" || decision["reason"].trim().length === 0) {
      return invalid(`decision for "${key}" needs a non-blank reason`, [key]);
    }
  }
  return null;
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

  const decisionViolation = blankReason(input.decisions);

  // 1. Confirmation — check the stored draft, or complete an already-created mission.
  const confirm = typeof input.confirm === "string" ? input.confirm.trim() : "";
  if (confirm.length > 0) {
    if (decisionViolation !== null) {
      return { ...emptyOutput("invalid", decisionViolation.message), violations: [decisionViolation] };
    }
    const row = await loadDraft(db, project, sessionId);
    const mission = await getMission(db, project, sessionId);
    if (row === null) {
      if (mission !== null && mission.mission_id === `swarmx-${confirm}`) {
        return createdFromExisting(db, mission, confirm, referenceMode);
      }
      return {
        ...emptyOutput("stale_draft", "the draft this hash belongs to no longer exists; start again without confirm"),
        next_actions: [{ tool: TOOL, why: "Re-run without confirm to draft the mission again." }],
      };
    }
    if (row.hash !== confirm) {
      return {
        ...emptyOutput("stale_draft", `hash ${confirm} does not match the current draft (${row.hash}); the draft was overwritten`),
        next_actions: [{ tool: TOOL, why: "Re-run without confirm to draft the current plan." }],
      };
    }

    const draft = row.draft as MissionDraft;
    const decisions = input.decisions as Record<string, { agent: string; reason: string }> | undefined;
    const roster = await loadRoster(runtime);
    const { agents, unresolved } = resolveAgents(draft.cells, roster, decisions);
    if (unresolved.length > 0) {
      return {
        ...emptyOutput(
          "needs_decisions",
          `cannot resolve an agent for ${unresolved.join(", ")}; pass decisions with a reason per cell`,
        ),
        hash: row.hash,
        cells: draft.cells.map((cell) => ({ key: cell.key, agent: agents[cell.key] ?? null, kind: cell.kind })),
        next_actions: [
          {
            tool: TOOL,
            args: { confirm: row.hash },
            why: "Confirm with decisions: { <cell>: { agent, reason } } for each unresolved cell.",
          },
        ],
      };
    }
    return createFromDraft(runtime, projectPath, project, sessionId, draft, agents, db, referenceMode, []);
  }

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
