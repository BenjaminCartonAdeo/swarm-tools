import type { CliToolError } from "../types";

import { isRecord } from "../workunit/commands/json";

import { CliError } from "./clierror";
import { EXPECTED_SWARM_VERSION, SWARMX_SWARM_BIN_ENV } from "./constants";
import { parseLeadingJson } from "./json";
import { redact } from "./redact";

/**
 * Extracts the backend tool error that `swarm tool <name>` prints on stdout
 * alongside a non-zero exit: `{success:false, error:{code, message, details?}}`.
 *
 * Returns `undefined` for any other stdout (banner noise, success payloads,
 * non-object payloads, an error without a string `message`).
 *
 * @param stdout - raw CLI stdout captured on the failing invocation.
 */
export function parseCliToolError(stdout: string): CliToolError | undefined {
  if (stdout.trim().length === 0) return undefined;

  let parsed: unknown;
  try {
    parsed = parseLeadingJson(stdout);
  } catch {
    return undefined;
  }

  if (!isRecord(parsed) || parsed.success !== false) return undefined;
  const error = parsed.error;
  if (!isRecord(error) || typeof error.message !== "string") return undefined;

  const toolError: { code: string; message: string; details?: unknown } = {
    code: typeof error.code === "string" && error.code.length > 0 ? error.code : "UNKNOWN",
    message: error.message,
  };
  if ("details" in error) {
    toolError.details = error.details;
  }
  return toolError;
}

/** Process-execution target shared by the runner and its diagnostics. */
export interface ExecTarget {
  /** Value stored on {@link CliError.tool}. */
  readonly tool: string;
  /** Human label used in diagnostics, e.g. `tool hive_ready`. */
  readonly command: string;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Maps a spawn failure to a redacted {@link CliError}. */
export function spawnFailure(target: ExecTarget, binary: string, error: unknown): CliError {
  if (errorCode(error) === "ENOENT") {
    return new CliError(
      "CliNotFound",
      target.tool,
      redact(
        `swarm CLI introuvable ("${binary}") ; installe swarm ${EXPECTED_SWARM_VERSION} ou définis ${SWARMX_SWARM_BIN_ENV}`,
      ),
    );
  }

  const detail = error instanceof Error ? error.message : String(error);
  return new CliError(
    "CliNonZero",
    target.tool,
    redact(`failed to spawn swarm CLI ("${binary}") for ${target.command}: ${detail}`),
  );
}
