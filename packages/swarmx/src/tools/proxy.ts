/**
 * Proxied-tool executor.
 *
 * Keeps the deprecated refusal, the call-context/permission checks and the
 * three routing steps in their original order. The per-tool guards live in
 * `proxy-rules.ts`, the special dispatch and backend runner in
 * `proxy-backend.ts`; neither module imports this one.
 */
import {
  UnsupportedToolError,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
  type ToolPermissionAssertion,
  type ToolSpec,
} from "../types";
import { asArguments } from "./errors";
import { applyToolGuards, assertCallContext } from "./proxy-rules";
import { dispatchSpecialTool, runBackendSpec } from "./proxy-backend";
import { syncRuntimeProjectPath } from "./runtime";

/** Local dispatch for `spec.kind === "local"`; injected by `registerTools`. */
export type LocalDispatcher = (
  spec: ToolSpec,
  runtime: SwarmxRuntime,
  input: Record<string, unknown>,
  context: ToolExecuteContextLike,
) => Promise<ToolExecuteResult>;

/**
 * Executes one catalogued tool.
 *
 * Order is part of the contract (Review Focus 3): deprecated throw →
 * call-context → permission → guards → special dispatch → backend/local.
 */
export async function executeSpec(
  spec: ToolSpec,
  runtime: SwarmxRuntime,
  input: unknown,
  context: ToolExecuteContextLike,
  assertPermission: (input: ToolPermissionAssertion) => Promise<void>,
  executeLocal: LocalDispatcher,
): Promise<ToolExecuteResult> {
  if (spec.status === "deprecated") {
    throw new UnsupportedToolError(spec.name, spec.deprecatedReason ?? "aucun remplacement documenté");
  }

  const sessionID = await assertCallContext(runtime, context, spec.name);
  await syncRuntimeProjectPath(runtime, sessionID);
  await assertPermission({
    sessionID,
    agent: context.agent as string,
    source: { type: "tool", messageID: context.messageID as string, id: context.id as string },
    action: spec.name,
    resources: [spec.name],
    save: [spec.name],
  });

  const args = await applyToolGuards(spec, runtime, context, asArguments(input));
  const special = await dispatchSpecialTool(spec, runtime, context, args, sessionID);
  if (special !== null) return special;
  if (spec.kind === "backend") return runBackendSpec(spec, runtime, args, sessionID);
  return executeLocal(spec, runtime, args, context);
}
