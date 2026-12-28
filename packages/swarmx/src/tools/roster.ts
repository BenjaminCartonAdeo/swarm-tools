import {
  agentCapabilities,
  agentProtocolMode,
  BROKER_COMPLETION_CONTRACT,
  canonicalAgentID,
  listRoster,
  resolveAgent,
  resolveWorkerProtocol,
  SWARM_WORKER_AGENT_ID,
  unknownAgentCandidates,
  type AgentProtocolMode,
  type RosterAgent,
} from "../roster";
import { loadCellSpec, refreezeCellSpec } from "../workunit/specs";
import {
  LocalToolError,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
} from "../types";
import { optionalStringInput, parseCells, requireStringInput, type ParsedCell } from "./errors";
import { loadRosterEntries, requireWorkUnitMissionScope } from "./runtime";

async function assignWorkUnitCell(
  tool: string,
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  cellID: string,
  agent: string,
): Promise<void> {
  const scope = await requireWorkUnitMissionScope(tool, runtime, context);
  const actor = { kind: "coordinator" as const, sessionId: scope.sessionID };
  const existingResult = await scope.runtime.db.query(
    "SELECT agent, state FROM swarmx_legacy_assignments WHERE project = ? AND cell_id = ? AND mission_pk = ?",
    [scope.projectID, cellID, scope.mission.id],
  );
  const existing: unknown = existingResult.rows[0];
  if (
    typeof existing === "object" && existing !== null && "state" in existing &&
    existing.state === "assigned" && "agent" in existing && typeof existing.agent === "string" &&
    existing.agent !== agent
  ) {
    await scope.runtime.commands.releaseAssignment(actor, { missionPk: scope.mission.id, cellId: cellID });
  }
  await scope.runtime.commands.assignCell(actor, { missionPk: scope.mission.id, cellId: cellID, agent });
}
function canonicalAgent(agent: RosterAgent): RosterAgent & { capabilities: ReturnType<typeof agentCapabilities> } {
  return {
    id: agent.id,
    name: agent.name,
    ...(agent.description === undefined ? {} : { description: agent.description }),
    mode: agent.mode,
    hidden: agent.hidden,
    capabilities: agentCapabilities(agent),
  };
}

function rosterContent(
  roster: readonly (RosterAgent & { capabilities: ReturnType<typeof agentCapabilities> })[],
): string {
  const lines = roster.map(
    (agent) =>
      `* ${agent.id} (${agent.mode}, ${agent.capabilities.protocol_mode} via ${agent.capabilities.closing_path})` +
      `${agent.description === undefined ? "" : ` — ${agent.description}`}`,
  );
  return [`${roster.length} dispatchable agents`, ...lines].join("\n");
}

export async function runRoster(runtime: SwarmxRuntime, context: ToolExecuteContextLike): Promise<ToolExecuteResult> {
  const all = await loadRosterEntries("swarm_roster", runtime, context);
  const dispatchable = listRoster(all).map(canonicalAgent);
  return {
    output: { total: all.length, count: dispatchable.length, agents: dispatchable },
    content: rosterContent(dispatchable),
  };
}

/** Rewrites the identity and protocol block of a frozen prompt for a new agent. */
export function refrozenAgentPrompt(
  prompt: string,
  agent: string,
  mode: AgentProtocolMode,
  workerProtocol: string | undefined,
): string {
  const withAgent = prompt.replace(/^Agent: .*$/m, `Agent: ${agent}`);
  if (mode === "refused") return withAgent;
  const protocol = mode === "broker" ? BROKER_COMPLETION_CONTRACT : resolveWorkerProtocol(workerProtocol);
  const pattern = /(\nProtocol:\n)[\s\S]*?(\n\nLong commands:)/;
  if (pattern.test(withAgent)) return withAgent.replace(pattern, `$1${protocol}$2`);
  return `${withAgent}\n\nProtocol:\n${protocol}`;
}


function tierAgentFor(roster: readonly RosterAgent[], tier: string | undefined): RosterAgent | undefined {
  if (tier === undefined) return undefined;
  return roster.find(
    (entry) => (entry.id === tier || entry.name === tier) && !entry.hidden && entry.mode !== "primary",
  );
}

function capabilitiesForAgent(
  roster: readonly RosterAgent[],
  agentID: string | null,
): ReturnType<typeof agentCapabilities> | undefined {
  if (agentID === null) return undefined;
  const entry = roster.find((candidate) => candidate.id === agentID);
  return entry === undefined ? undefined : agentCapabilities(entry);
}

function resolveOneCell(cell: ParsedCell, roster: readonly RosterAgent[], worker: string) {
  // Tech hints take priority over tier: if the files indicate a specialized
  // agent that exists in the roster, use it instead of the generic tier.
  const techResolved = resolveAgent(
    { title: cell.title, ...(cell.files === undefined ? {} : { files: cell.files }) },
    roster,
    worker,
  );
  const tierAgent = tierAgentFor(roster, cell.tier);
  const resolved =
    techResolved.agent !== null && techResolved.agent !== worker
      ? techResolved
      : tierAgent === undefined
        ? techResolved
        : {
            agent: tierAgent.id,
            rationale: `explicit tier ${cell.tier}: ${tierAgent.id}`,
            needs_arbitration: false,
            candidates: [tierAgent.id],
          };
  const capabilities = capabilitiesForAgent(roster, resolved.agent);
  return {
    ...(cell.beadID === undefined ? {} : { bead_id: cell.beadID }),
    title: cell.title,
    ...(cell.tier === undefined ? {} : { tier: cell.tier }),
    ...resolved,
    ...(capabilities === undefined ? {} : { capabilities }),
  };
}

export async function runResolveAgent(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const cells = parseCells(input);
  const worker = optionalStringInput("swarm_resolve_agent", input, "swarm_worker") ?? SWARM_WORKER_AGENT_ID;
  const apply = input.apply === true;
  const roster = await loadRosterEntries("swarm_resolve_agent", runtime, context);
  const results = cells.map((cell) => resolveOneCell(cell, roster, worker));

  if (apply) {
    for (const result of results) {
      if (result.agent === null) continue;
      if (result.bead_id === undefined) {
        throw new LocalToolError(
          "swarm_resolve_agent",
          "invalid_input",
          `cannot persist the assignment of "${result.title}": bead_id is required when apply=true`,
        );
      }
      await assignWorkUnitCell("swarm_resolve_agent", runtime, context, result.bead_id, result.agent);
    }
  }

  const arbitrations = results.filter((result) => result.needs_arbitration).length;
  const lines = results.map((result) => {
    const id = result.bead_id ?? "(no bead_id)";
    const target = result.agent ?? "ARBITRATION REQUIRED";
    return `- ${id} -> ${target} [${result.rationale}]`;
  });
  return {
    output: {
      apply,
      roster: { total: roster.length, dispatchable: listRoster(roster).length },
      needsArbitration: arbitrations,
      results,
    },
    content: [
      `${results.length} cells, ${arbitrations} need arbitration, ${results.length - arbitrations} placed.`,
      apply ? "Assignments persisted." : "Pass apply=true to persist assignments.",
      ...lines,
    ].join("\n"),
  };
}

export function rejectIfNotDispatchable(
  tool: string,
  entry: RosterAgent,
  capabilities: ReturnType<typeof agentCapabilities>,
): void {
  if (entry.hidden || entry.mode === "primary") {
    throw new LocalToolError(
      tool,
      "agent_not_dispatchable",
      `agent "${entry.id}" is ${entry.hidden ? "hidden" : "primary"} and cannot receive subtasks`,
    );
  }
  if (capabilities.closing_path === "none") {
    throw new LocalToolError(
      tool,
      "agent_not_dispatchable",
      `agent "${entry.id}" has no executable closing path and cannot receive subtasks`,
    );
  }
}

export async function runSetAgent(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const beadID = requireStringInput("swarm_set_agent", input, "bead_id");
  const requested = requireStringInput("swarm_set_agent", input, "agent");
  const rationale = optionalStringInput("swarm_set_agent", input, "rationale") ?? "";
  const roster = await loadRosterEntries("swarm_set_agent", runtime, context);
  const agentID = canonicalAgentID(roster, requested);
  const entry = agentID === undefined ? undefined : roster.find((agent) => agent.id === agentID);
  if (entry === undefined) {
    const candidates = unknownAgentCandidates(roster);
    throw new LocalToolError(
      "swarm_set_agent",
      "agent_unknown",
      `agent "${requested}" is not in the roster; candidates: ${candidates.length > 0 ? candidates.join(", ") : "none"}`,
      [{ tool: "swarm_roster", why: "Read the exact canonical agent ids from the roster." }],
    );
  }
  const capabilities = agentCapabilities(entry);
  rejectIfNotDispatchable("swarm_set_agent", entry, capabilities);
  // Broker mode accepts agents that lack swarm tools: the coordinator records
  // their returned result through swarm_worker_result and reviews the diff.
  // Re-freeze the cell spec in one write so the persisted agent, protocol mode,
  // capabilities and prompt identity agree with the new assignment.
  const scope = await requireWorkUnitMissionScope("swarm_set_agent", runtime, context);
  const existingSpec = await loadCellSpec(scope.runtime.db, beadID);
  if (existingSpec !== null) {
    await refreezeCellSpec(scope.runtime.db, {
      cellId: beadID,
      agentCanonique: entry.id,
      capabilities,
      renderedPrompt: refrozenAgentPrompt(
        existingSpec.renderedPrompt,
        entry.id,
        agentProtocolMode(entry),
        runtime.workerProtocol,
      ),
    });
  }
  await assignWorkUnitCell("swarm_set_agent", runtime, context, beadID, entry.id);
  return {
    output: {
      bead_id: beadID,
      agent: entry.id,
      canonical_agent: entry.id,
      capabilities,
      rationale,
      persisted: true,
    },
    content: `Assignment stored for ${beadID}: agent=${entry.id} (${capabilities.protocol_mode} via ${capabilities.closing_path})`,
  };
}
