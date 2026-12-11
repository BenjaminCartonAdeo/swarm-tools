import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Binary used when neither `binary` nor `$SWARMX_SWARM_BIN` is set. */
export const DEFAULT_SWARM_BINARY = (() => {
  const local = join(homedir(), ".local", "bin", "swarm");
  return existsSync(local) ? local : "swarm";
})();

/** Environment variable overriding the `swarm` executable path. */
export const SWARMX_SWARM_BIN_ENV = "SWARMX_SWARM_BIN";

/** Default hard deadline for a single invocation. */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Default ceiling for cumulative stdout + stderr bytes. */
export const DEFAULT_MAX_BYTES = 1_000_000;

/** Version advertised in actionable "not found" diagnostics. */
export const EXPECTED_SWARM_VERSION = "0.63.2";
