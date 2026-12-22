import {
  BROKER_COMPLETION_CONTRACT,
  WORKER_PROTOCOL_FALLBACK,
  countOccurrences,
  loadProtocolRoster,
  protocolModeForAgent,
  renderSubtaskPrompt,
  resolveWorkerProtocol,
  type ProtocolRosterRuntime,
  type RenderPromptInput,
} from "../roster";
import { emitViolation } from "../session-events";
import {
  LocalToolError,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
} from "../types";
import { optionalStringInput, requireStringArrayInput, requireStringInput } from "./errors";
import { resolveSessionID } from "./runtime";
import { loadCellSpec } from "../workunit/specs";

function hasRenderFields(input: Record<string, unknown>): boolean {
  return (
    input.agent_name !== undefined ||
    input.subtask_title !== undefined ||
    input.subtask_description !== undefined ||
    input.files !== undefined
  );
}

async function readFrozenPrompt(
  runtime: SwarmxRuntime,
  beadID: string,
  epicID: string,
): Promise<ToolExecuteResult> {
  const workUnit = runtime.workUnit;
  if (workUnit === undefined) {
    throw new LocalToolError("swarm_subtask_prompt", "runtime_unavailable", "mission storage is not wired");
  }
  const spec = await loadCellSpec(workUnit.db, beadID);
  if (spec === null) {
    throw new LocalToolError(
      "swarm_subtask_prompt",
      "not_found",
      `no frozen prompt is stored for cell ${beadID}`,
    );
  }
  const assigned = await workUnit.db.query<{ agent: string }>(
    `SELECT agent FROM swarmx_legacy_assignments
     WHERE cell_id = ? AND mission_pk = ? AND state = 'assigned' LIMIT 1`,
    [beadID, spec.missionPk],
  );
  const agent = assigned.rows[0]?.agent ?? spec.spec.agent ?? "";
  return {
    output: { agent, bead_id: beadID, epic_id: epicID, prompt: spec.renderedPrompt },
    content: spec.renderedPrompt,
  };
}

function emitMissingProtocol(
  runtime: SwarmxRuntime,
  input: Record<string, unknown>,
  context: ToolExecuteContextLike,
): void {
  emitViolation(runtime.sessionEvents, {
    sessionID: resolveSessionID(runtime, context),
    epicID: typeof input.epic_id === "string" ? input.epic_id : undefined,
    violationType: "missing_worker_protocol",
    payload: {
      tool: "swarm_subtask_prompt",
      bead_id: typeof input.bead_id === "string" ? input.bead_id : null,
      agent_name: typeof input.agent_name === "string" ? input.agent_name : null,
    },
  });
}

function promptInputFrom(
  input: Record<string, unknown>,
  sharedContext: string | undefined,
  protocol: string,
): RenderPromptInput {
  return {
    cellID: requireStringInput("swarm_subtask_prompt", input, "bead_id"),
    epicID: requireStringInput("swarm_subtask_prompt", input, "epic_id"),
    agent: requireStringInput("swarm_subtask_prompt", input, "agent_name"),
    title: requireStringInput("swarm_subtask_prompt", input, "subtask_title"),
    description: requireStringInput("swarm_subtask_prompt", input, "subtask_description"),
    files: requireStringArrayInput("swarm_subtask_prompt", input, "files"),
    ...(sharedContext === undefined ? {} : { sharedContext }),
    protocol,
  };
}

async function renderPromptResult(
  runtime: SwarmxRuntime,
  input: Record<string, unknown>,
  context: ToolExecuteContextLike,
): Promise<ToolExecuteResult> {
  const sharedContext = optionalStringInput("swarm_subtask_prompt", input, "shared_context");
  const agentName = requireStringInput("swarm_subtask_prompt", input, "agent_name");
  // Broker agents lack swarm tools: render the broker completion contract
  // instead of the native swarm worker protocol. Native stays the default when
  // no roster reader is wired.
  const roster = await loadProtocolRoster(runtime as ProtocolRosterRuntime);
  const mode = roster === undefined ? "native" : protocolModeForAgent(roster, agentName);
  if (mode === "refused") {
    throw new LocalToolError(
      "swarm_subtask_prompt",
      "agent_not_dispatchable",
      `agent ${agentName} is hidden, primary or absent from the roster; assign a dispatchable subagent`,
    );
  }
  // Fail closed: a missing or blank protocol resolves to the load-or-stop
  // instruction instead of rendering an unguarded prompt.
  const protocol =
    mode === "broker" ? BROKER_COMPLETION_CONTRACT : resolveWorkerProtocol(runtime.workerProtocol);
  if (mode === "native" && protocol === WORKER_PROTOCOL_FALLBACK) {
    emitMissingProtocol(runtime, input, context);
  }
  const promptInput = promptInputFrom(input, sharedContext, protocol);
  const prompt = renderSubtaskPrompt(promptInput);
  const injections = countOccurrences(prompt, protocol);
  if (injections !== 1) {
    throw new LocalToolError(
      "swarm_subtask_prompt",
      "protocol_injection_invalid",
      `the worker protocol must appear exactly once in the rendered prompt (found ${injections})`,
    );
  }
  return {
    output: {
      agent: promptInput.agent,
      bead_id: promptInput.cellID,
      epic_id: promptInput.epicID,
      prompt,
    },
    content: prompt,
  };
}

export async function runSubtaskPrompt(
  runtime: SwarmxRuntime,
  input: Record<string, unknown>,
  context: ToolExecuteContextLike,
): Promise<ToolExecuteResult> {
  const beadID = optionalStringInput("swarm_subtask_prompt", input, "bead_id");
  const epicID = optionalStringInput("swarm_subtask_prompt", input, "epic_id");
  if (!hasRenderFields(input) && beadID !== undefined && epicID !== undefined) {
    return readFrozenPrompt(runtime, beadID, epicID);
  }
  return renderPromptResult(runtime, input, context);
}
