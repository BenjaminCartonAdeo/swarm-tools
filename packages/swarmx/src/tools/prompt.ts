import {
  WORKER_PROTOCOL_FALLBACK,
  countOccurrences,
  renderSubtaskPrompt,
  resolveWorkerProtocol,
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

export async function runSubtaskPrompt(
  runtime: SwarmxRuntime,
  input: Record<string, unknown>,
  context: ToolExecuteContextLike,
): Promise<ToolExecuteResult> {
  const readOnlyBeadID = optionalStringInput("swarm_subtask_prompt", input, "bead_id");
  const readOnlyEpicID = optionalStringInput("swarm_subtask_prompt", input, "epic_id");
  const renderFieldsPresent =
    input.agent_name !== undefined ||
    input.subtask_title !== undefined ||
    input.subtask_description !== undefined ||
    input.files !== undefined;
  if (!renderFieldsPresent && readOnlyBeadID !== undefined && readOnlyEpicID !== undefined) {
    const workUnit = runtime.workUnit;
    if (workUnit === undefined) {
      throw new LocalToolError("swarm_subtask_prompt", "runtime_unavailable", "mission storage is not wired");
    }
    const spec = await loadCellSpec(workUnit.db, readOnlyBeadID);
    if (spec === null) {
      throw new LocalToolError(
        "swarm_subtask_prompt",
        "not_found",
        `no frozen prompt is stored for cell ${readOnlyBeadID}`,
      );
    }
    const assigned = await workUnit.db.query<{ agent: string }>(
      `SELECT agent FROM swarmx_legacy_assignments
       WHERE cell_id = ? AND mission_pk = ? AND state = 'assigned' LIMIT 1`,
      [readOnlyBeadID, spec.missionPk],
    );
    const agent = assigned.rows[0]?.agent ?? spec.spec.agent ?? "";
    return {
      output: {
        agent,
        bead_id: readOnlyBeadID,
        epic_id: readOnlyEpicID,
        prompt: spec.renderedPrompt,
      },
      content: spec.renderedPrompt,
    };
  }
  const sharedContext = optionalStringInput("swarm_subtask_prompt", input, "shared_context");
  // Fail closed: a missing or blank protocol resolves to the load-or-stop
  // instruction instead of rendering an unguarded prompt.
  const protocol = resolveWorkerProtocol(runtime.workerProtocol);
  if (protocol === WORKER_PROTOCOL_FALLBACK) {
    // The catalogue carried no swarm-worker-protocol skill: the prompt still
    // fails closed, but the gap is a violation worth recording.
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
  const promptInput: RenderPromptInput = {
    cellID: requireStringInput("swarm_subtask_prompt", input, "bead_id"),
    epicID: requireStringInput("swarm_subtask_prompt", input, "epic_id"),
    agent: requireStringInput("swarm_subtask_prompt", input, "agent_name"),
    title: requireStringInput("swarm_subtask_prompt", input, "subtask_title"),
    description: requireStringInput("swarm_subtask_prompt", input, "subtask_description"),
    files: requireStringArrayInput("swarm_subtask_prompt", input, "files"),
    ...(sharedContext === undefined ? {} : { sharedContext }),
    protocol,
  };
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
