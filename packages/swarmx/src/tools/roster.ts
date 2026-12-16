import {
  agentMissingWorkerTools,
  listRoster,
  resolveAgent,
  SWARM_WORKER_AGENT_ID,
  type RosterAgent,
} from "../roster";
import {
  LocalToolError,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
} from "../types";
import { optionalStringInput, parseCells, requireStringInput } from "./errors";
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
function canonicalAgent(agent: RosterAgent): RosterAgent {
  return {
    id: agent.id,
    name: agent.name,
    ...(agent.description === undefined ? {} : { description: agent.description }),
    mode: agent.mode,
    hidden: agent.hidden,
  };
}

function findRosterAgent(roster: readonly RosterAgent[], raw: string): RosterAgent | undefined {
  const target = raw.trim().toLowerCase();
  const targetSegment = target.split("/").pop() ?? target;
  return roster.find((agent) => {
    const id = agent.id.toLowerCase();
    const name = agent.name.toLowerCase();
    return (
      id === target ||
      name === target ||
      (id.split("/").pop() ?? id) === targetSegment ||
      (name.split("/").pop() ?? name) === targetSegment
    );
  });
}

function rosterContent(roster: readonly RosterAgent[]): string {
  const lines = roster.map(
    (agent) => `* ${agent.id} (${agent.mode})${agent.description === undefined ? "" : ` — ${agent.description}`}`,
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


export async function runResolveAgent(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const cells = parseCells(input);
  const worker = optionalStringInput("swarm_resolve_agent", input, "swarm_worker") ?? SWARM_WORKER_AGENT_ID;
  const apply = input.apply === true;
  const roster = await loadRosterEntries("swarm_resolve_agent", runtime, context);

  const results = cells.map((cell) => {
    // Tech hints take priority over tier: if the files indicate a specialized
    // agent that exists in the roster, use it instead of the generic tier.
    const techResolved = resolveAgent(
      { title: cell.title, ...(cell.files === undefined ? {} : { files: cell.files }) },
      roster,
      worker,
    );
    const tierAgent =
      cell.tier === undefined
        ? undefined
        : roster.find(
            (entry) =>
              (entry.id === cell.tier || entry.name === cell.tier) &&
              !entry.hidden &&
              entry.mode !== "primary",
          );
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
    return {
      ...(cell.beadID === undefined ? {} : { bead_id: cell.beadID }),
      title: cell.title,
      ...(cell.tier === undefined ? {} : { tier: cell.tier }),
      ...resolved,
    };
  });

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

export async function runSetAgent(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const beadID = requireStringInput("swarm_set_agent", input, "bead_id");
  const requested = requireStringInput("swarm_set_agent", input, "agent");
  const rationale = optionalStringInput("swarm_set_agent", input, "rationale") ?? "";
  const roster = await loadRosterEntries("swarm_set_agent", runtime, context);
  const entry = findRosterAgent(roster, requested);
  if (entry === undefined) {
    throw new LocalToolError(
      "swarm_set_agent",
      "agent_unknown",
      `agent "${requested}" is not in the roster; run swarm_roster for the exact ids`,
    );
  }
  if (entry.hidden || entry.mode === "primary") {
    throw new LocalToolError(
      "swarm_set_agent",
      "agent_not_dispatchable",
      `agent "${entry.id}" is ${entry.hidden ? "hidden" : "primary"} and cannot receive subtasks`,
    );
  }
  const missingTools = agentMissingWorkerTools(entry);
  if (missingTools.length > 0) {
    throw new LocalToolError(
      "swarm_set_agent",
      "agent_not_dispatchable",
      `agent "${entry.id}" cannot call required swarm worker tools: ${missingTools.join(", ")}`,
    );
  }
  await assignWorkUnitCell("swarm_set_agent", runtime, context, beadID, entry.id);
  return {
    output: { bead_id: beadID, agent: entry.id, rationale, persisted: true },
    content: `Assignment stored for ${beadID}: agent=${entry.id}`,
  };
}
