/**
 * `swarm_start_mission` — one call that validates a coordinator-authored cell
 * plan, drafts it, and (on confirmation, or under `--auto` when risk-free)
 * creates the epic, cells, mission and frozen specs in-process.
 *
 * The tool owns no state of its own: the draft lives in
 * `swarmx_mission_drafts` (one per project and session), creation is idempotent
 * through `createMissionFromDraft`, and confirmation is the draft hash so a
 * stale coordinator cannot create a mission from a plan the user never saw.
 *
 * The entry point is only the wiring: guards, then the confirmation branch
 * (`mission-confirm.ts`), then the draft path's build and persist steps
 * (`mission-draft.ts`).
 */
import { readFile } from "node:fs/promises";

import { confirmDraft } from "./mission-confirm.js";
import { buildDraft, draftOutput, persistDraft, type DraftToolDeps } from "./mission-draft.js";
import { TOOL, type MissionToolDeps, type StartMissionInput, type StartMissionOutput } from "./mission-create.js";
import { realPreflightPorts, type PreflightPorts } from "./preflight.js";
import { promptReferenceMode } from "./prompt.js";
import { asProjectPath } from "../project-path.js";
import { LocalToolError, type SwarmxRuntime, type ToolExecuteContextLike } from "../types.js";

export type { StartMissionCell, StartMissionInput, StartMissionOutput } from "./mission-create.js";

export interface StartMissionOptions {
  preflightPorts?: PreflightPorts;
  readTextFile?: (path: string) => Promise<string>;
  now?: () => number;
  /** Overrides `promptReferenceMode()` (tests only). */
  referenceMode?: boolean;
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

  const deps: MissionToolDeps = {
    runtime,
    db: workUnit.db,
    project,
    sessionId,
    projectPath,
    referenceMode: options.referenceMode ?? promptReferenceMode(),
  };

  // 1. Confirmation — check the stored draft, or complete an already-created mission.
  const confirmed = await confirmDraft(deps, input);
  if (confirmed !== null) return confirmed;

  // 2. Fresh path — build the draft read-only, then persist it.
  const draftDeps: DraftToolDeps = {
    ...deps,
    ports: options.preflightPorts ?? realPreflightPorts(),
    readText: options.readTextFile ?? ((path: string) => readFile(path, "utf8")),
    now: options.now ?? (() => Date.now()),
  };
  const built = await buildDraft(draftDeps, input);
  if (built.status !== "ready") return draftOutput(built);
  return persistDraft(deps, built.draft, built.flags, built);
}
