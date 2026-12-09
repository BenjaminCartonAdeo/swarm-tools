/**
 * `swarm_waive_dependency` — coordinator-only, reversible dependency waiver
 * (Lot 3 Task 23).
 *
 * A cell's dispatch is refused while a spec dependency has no `DONE` unit.
 * A waiver records why the dependency is not needed and is persisted through
 * `setWaiver` (Task 15); revoking it restores the gate.
 */
import {
  LocalToolError,
  type DispatchAgentList,
  type DispatchAgentInfo,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
} from "../types";
import { loadCellSpec, setWaiver } from "../workunit/specs";

const TOOL = "swarm_waive_dependency";
const COORDINATOR_AGENTS = new Set(["build", "plan", "swarm/swarm-coordinator"]);

function agentList(listed: DispatchAgentList): readonly DispatchAgentInfo[] {
  if (Array.isArray(listed)) return listed as readonly DispatchAgentInfo[];
  return (listed as { readonly data: readonly DispatchAgentInfo[] }).data;
}

async function requireCoordinator(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
): Promise<void> {
  if (!COORDINATOR_AGENTS.has(context.agent ?? "")) {
    throw new LocalToolError(TOOL, "conflict", "only the canonical swarm coordinator may waive a dependency");
  }
  if (runtime.listAgents === undefined) {
    throw new LocalToolError(TOOL, "runtime_unavailable", "cannot verify the calling agent");
  }
  const caller = agentList(await runtime.listAgents()).find((agent) => agent.id === context.agent);
  if (caller === undefined || caller.mode !== "primary") {
    throw new LocalToolError(TOOL, "conflict", "only the canonical swarm coordinator may waive a dependency");
  }
}

function requireString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new LocalToolError(TOOL, "invalid_input", `${key} must be a non-empty string`);
  }
  return value;
}

/** Records or revokes a waiver for one declared dependency of one cell. */
export async function runWaiveDependency(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  await requireCoordinator(runtime, context);
  const workUnit = runtime.workUnit;
  if (workUnit === undefined) {
    throw new LocalToolError(TOOL, "runtime_unavailable", "the WorkUnit runtime is not wired");
  }
  const cellId = requireString(input, "cell_id");
  const dependencyId = requireString(input, "dependency_id");
  const revoke = input.revoke === true;
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!revoke && reason.length === 0) {
    throw new LocalToolError(TOOL, "invalid_input", "a waiver needs a non-blank reason");
  }

  const spec = await loadCellSpec(workUnit.db, cellId);
  if (spec === null) {
    throw new LocalToolError(TOOL, "not_found", `cell ${cellId} has no stored spec`);
  }
  const dependencies = spec.spec.depends_on ?? [];
  if (!dependencies.includes(dependencyId)) {
    throw new LocalToolError(
      TOOL,
      "invalid_input",
      `cell ${cellId} does not depend on ${dependencyId}; declared: ${dependencies.join(", ") || "(none)"}`,
    );
  }

  const row = await setWaiver(workUnit.db, { cellId, dependencyId, reason, revoke });
  const waived = row?.waived ?? [];
  const active = waived.some((entry) => entry.dependencyId === dependencyId);
  return {
    output: {
      cell_id: cellId,
      dependency_id: dependencyId,
      waived: active,
      waived_dependencies: waived.map((entry) => ({
        dependency_id: entry.dependencyId,
        reason: entry.reason,
        at: entry.at,
      })),
    },
    content: active
      ? `waived dependency ${dependencyId} of ${cellId}: ${reason}`
      : `revoked the waiver of dependency ${dependencyId} of ${cellId}`,
  };
}
