/**
 * Tool catalogue exposed by the swarmx plugin (Task 3).
 *
 * Source of truth: the 81 V1 declarations in `plugins.v1/swarm-dispatch.ts`
 * (name, description, args) and `swarm tool --list` 0.63.2 (117 names).
 * Only metadata is carried over — V1 `execute` bodies are deliberately dropped.
 *
 * Distribution is not restated here: `PROXIED_SPECS`, `LOCAL_SPECS` and
 * `ALL_SPECS` are the data, and `tests/catalog.test.ts` derives every count
 * from them (backend active, local active, deprecated with no compatible
 * replacement contract, and the proven alias `beads_link_thread` →
 * `hive_link_thread`).
 *
 * Router: active/alias backend → `runtime.runTool(backendName, args)`;
 * deprecated → `UnsupportedToolError` (`unsupported_tool:<name>`); local →
 * in-process handler (typed `LocalToolError` when a dependency is missing).
 *
 * After the Task 6 split this file only holds the registry: the spec lookup
 * helpers, the local dispatch switch, and `registerTools`. Handlers live in
 * `src/tools/*.ts` and the proxied executor routes through `tools/proxy.ts`.
 */
import {
  LocalToolError,
  type SwarmxRuntime,
  type ToolContextLike,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
  type ToolSpec,
} from "./types";
import { asArguments } from "./tools/errors";
import { executeSpec } from "./tools/proxy";
import { handleStartMission, type StartMissionInput } from "./start/mission-tool";
import { runWaiveDependency } from "./tools/waive";
import { runSwarmStatus } from "./tools/status";
import { ALL_SPECS, LOCAL_SPECS, PROXIED_SPECS, SWARMX_TOOL_SPECS } from "./tools/specs";

/** Consolidation cell arguments were public before the split; keep the path stable. */
export { consolidationCreateArgs } from "./tools/consolidation";
export { ALL_SPECS, LOCAL_SPECS, PROXIED_SPECS, SWARMX_TOOL_SPECS };
import { runResolveAgent, runRoster, runSetAgent } from "./tools/roster";
import { runSubtaskPrompt } from "./tools/prompt";
import { runFinish, runSetBudget } from "./tools/budget";
import { runAmendCompletion, runCancelCompletion, runMissionStatus, runReconcile, runReset } from "./tools/mission";
import { runWorkerResult } from "./tools/worker-result";
import { runAgentAudit, runDoctor, runPreflight, runProbe, runRepoInventory } from "./tools/inspect";


const SPEC_BY_NAME: ReadonlyMap<string, ToolSpec> = new Map(
  SWARMX_TOOL_SPECS.map((spec) => [spec.name, spec]),
);

/**
 * Looks up a spec by effective tool name.
 *
 * @param name - exposed tool name (identical to the V1 name).
 * @returns The matching spec, or `undefined` when the name is unknown.
 */
export function findToolSpec(name: string): ToolSpec | undefined {
  return SPEC_BY_NAME.get(name);
}

/**
 * Every registered tool name, in registration order (not sorted).
 *
 * @returns The registered names, one per spec in {@link ALL_SPECS}.
 */
export function catalogToolNames(): readonly string[] {
  return ALL_SPECS.map((spec) => spec.name);
}

/** @returns Exposed tool names, sorted for stable output. */
export function listToolNames(): string[] {
  return [...catalogToolNames()].sort();
}

/** One row of the V1 → V2 compatibility matrix. */
export interface CompatibilityRow {
  name: string;
  kind: ToolSpec["kind"];
  backendName?: string;
  status: ToolSpec["status"];
  reason?: string;
}

/**
 * @returns The compatibility matrix (name, kind, backendName, status, reason).
 */
export function getCompatibilityMatrix(): CompatibilityRow[] {
  return SWARMX_TOOL_SPECS.map((spec) => {
    const row: CompatibilityRow = { name: spec.name, kind: spec.kind, status: spec.status };
    if (spec.backendName !== undefined) {
      row.backendName = spec.backendName;
    }
    if (spec.deprecatedReason !== undefined) {
      row.reason = spec.deprecatedReason;
    }
    return row;
  });
}


function asExecuteContext(context: unknown): ToolExecuteContextLike {
  if (typeof context !== "object" || context === null) return {};
  return context as ToolExecuteContextLike;
}


async function executeLocal(
  spec: ToolSpec,
  runtime: SwarmxRuntime,
  input: unknown,
  context: ToolExecuteContextLike,
): Promise<ToolExecuteResult> {
  const args = asArguments(input);
  switch (spec.name) {
    case "swarm_status":
      return runSwarmStatus(runtime, args);
    case "swarm_roster":
      return runRoster(runtime, context);
    case "swarm_resolve_agent":
      return runResolveAgent(runtime, context, args);
    case "swarm_set_agent":
      return runSetAgent(runtime, context, args);
    case "swarm_subtask_prompt":
      return runSubtaskPrompt(runtime, args, context);
    case "swarm_set_budget":
      return runSetBudget(runtime, context, args);
    case "swarm_finish":
      return runFinish(runtime, context, args);
    case "swarm_mission_status":
      return runMissionStatus(runtime, context);
    case "swarm_cancel_completion":
      return runCancelCompletion(runtime, context, args);
    case "swarm_reconcile":
      return runReconcile(runtime, context, args);
    case "swarm_waive_dependency":
      return runWaiveDependency(runtime, context, args);
    case "swarm_amend_completion":
      return runAmendCompletion(runtime, context, args);
    case "swarm_reset":
      return runReset(runtime, context);
    case "swarm_repo_inventory":
      return runRepoInventory(runtime, context);
    case "swarm_preflight":
      return runPreflight(runtime, args);
    case "swarm_start_mission": {
      const started = await handleStartMission(
        runtime,
        context,
        args as unknown as StartMissionInput,
      );
      return { output: started, content: started.summary };
    }
    case "swarm_probe":
      return runProbe(runtime, args);
    case "swarm_doctor":
      return runDoctor(runtime, args);
    case "swarm_worker_result":
      return runWorkerResult(runtime, context, args);
    case "swarm_agent_audit":
      return runAgentAudit(runtime, context);
    default:
      throw new LocalToolError(
        spec.name,
        "runtime_unavailable",
        "no handler is registered for this local tool",
      );
  }
}

/**
 * Permissive output schema declared by every swarmx tool.
 *
 * V2 refuses any handler result that carries an `output` field when the tool
 * declared no output schema: `Tool result declared output without an output
 * schema`. Every swarmx handler returns `{ output }` — a CLI string, a local
 * object, or `undefined` for void operations — so a single permissive standard
 * schema is declared once here instead of once per tool.
 *
 * A Standard Schema is used rather than an empty JSON Schema because the host
 * validates against `fi` (JSON values only) for plain schemas, which would
 * reject `undefined` outputs, while `validate` accepts any value.
 */
const SWARMX_OUTPUT_SCHEMA = {
  "~standard": {
    version: 1,
    vendor: "swarmx",
    validate: (value: unknown) => ({ value }),
    jsonSchema: { output: () => ({}) },
  },
} as const;

/**
 * Registers every catalogue tool through one synchronous, replayable transform.
 *
 * The callback performs no I/O and rebuilds the same definitions on every
 * replay, so registering twice is idempotent.
 *
 * @param ctx - context exposing `tool.transform` (production: `Plugin.Context`).
 * @param runtime - backend execution boundary (production: CLI runner).
 */
export async function registerTools(ctx: ToolContextLike, runtime: SwarmxRuntime): Promise<void> {
  await ctx.tool.transform((editor) => {
    for (const spec of SWARMX_TOOL_SPECS) {
      editor.add({
        name: spec.name,
        description: spec.description,
        input: spec.inputSchema,
        output: SWARMX_OUTPUT_SCHEMA,
        execute: (input, context) =>
          executeSpec(
            spec,
            runtime,
            input,
            asExecuteContext(context),
            (permission) => ctx.permission.assert(permission),
            executeLocal,
          ),
      });
    }
  });
}
