/**
 * Robust, redacted adapter for the local `swarm` CLI.
 *
 * Contract highlights:
 *   - spawns `swarm tool <name> --json <args>` (binary overridable through
 *     `RunToolOptions.binary` or `$SWARMX_SWARM_BIN`);
 *   - never throws on a zero exit; parses tolerant leading JSON;
 *   - maps every failure mode to a typed {@link CliError} code;
 *   - caps cumulative stdout + stderr bytes and kills the child on overflow;
 *   - redacts secrets from every diagnostic and never writes logs to disk.
 *
 * No direct `effect` import: this module is plain Promise-based Node/Bun code.
 *
 * This file is a barrel: the implementation lives under `./cli/` — constants,
 * secret redaction, JSON/output parsing, error mapping, the child-process
 * runner, and the public operations.
 */
export type { CliErrorCode, CliToolError, RunToolOptions, SwarmCliRunner } from "./types";

export { CliError } from "./cli/clierror";
export {
  DEFAULT_MAX_BYTES,
  DEFAULT_SWARM_BINARY,
  DEFAULT_TIMEOUT_MS,
  SWARMX_SWARM_BIN_ENV,
} from "./cli/constants";
export { parseCliToolError } from "./cli/errors";
export { parseLeadingJson } from "./cli/json";
export {
  createSwarmCliRunner,
  listTools,
  runTool,
  version,
} from "./cli/operations";
export { redact } from "./cli/redact";
