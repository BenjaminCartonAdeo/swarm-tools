import type { RunToolOptions, SwarmCliRunner } from "../types";

import { CliError } from "./clierror";
import type { ExecTarget } from "./errors";
import { normalisePayload, parseLeadingJson, stripAnsi } from "./json";
import { redact } from "./redact";
import { execSwarm } from "./runner";

/**
 * Runs one backend tool and returns its parsed, minimally-normalised payload.
 *
 * @param name - CLI tool name, e.g. `"hive_ready"`.
 * @param args - arguments serialised as the `--json` payload.
 * @param opts - binary, cwd, cancellation, deadline, byte cap and env overrides.
 * @throws {@link CliError} for every documented failure mode.
 */
export async function runTool(
  name: string,
  args: Record<string, unknown>,
  opts: RunToolOptions = {},
): Promise<unknown> {
  const target: ExecTarget = { tool: name, command: `tool ${name}` };
  const { stdout } = await execSwarm(
    ["tool", name, "--json", JSON.stringify(args)],
    opts,
    target,
  );

  return normalisePayload(parseLeadingJson(stdout, name));
}

/**
 * Lists backend tool names from `swarm tool --list`.
 *
 * Banner lines, category headers (e.g. `hive:`) and usage examples are ignored;
 * results are deduplicated and sorted.
 */
export async function listTools(opts: RunToolOptions = {}): Promise<string[]> {
  const target: ExecTarget = { tool: "tool --list", command: "tool --list" };
  const { stdout } = await execSwarm(["tool", "--list"], opts, target);
  const names = new Set<string>();

  for (const line of stripAnsi(stdout).split(/\r?\n/)) {
    const candidate = line.trim();
    // Tool names are `namespace_tool` identifiers on their own line; the
    // namespace separator may be `_` or `-` (e.g. `semantic-memory_find`).
    // Category headers end with `:` and usage/example lines contain spaces.
    if (/^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+$/.test(candidate)) {
      names.add(candidate);
    }
  }

  return [...names].sort((left, right) => left.localeCompare(right));
}

/**
 * Returns the semantic version reported by `swarm --version`.
 *
 * @throws {@link CliError} with code `CliInvalidJson` when no version is found.
 */
export async function version(opts: RunToolOptions = {}): Promise<string> {
  const target: ExecTarget = { tool: "--version", command: "--version" };
  const { stdout } = await execSwarm(["--version"], opts, target);
  const clean = stripAnsi(stdout);

  const preferred = /version\s*:?\s*v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i.exec(clean);
  const fallback = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(clean);
  const match = preferred ?? fallback;

  if (match === null) {
    return Promise.reject(
      new CliError(
        "CliInvalidJson",
        target.tool,
        redact(`could not parse swarm version from output: ${clean.trim().slice(0, 200)}`),
      ),
    );
  }

  return match[1];
}

/**
 * Creates a runner that applies shared defaults to every invocation.
 *
 * @param defaults - binary, cwd, cancellation, deadline, cap and env defaults.
 */
export function createSwarmCliRunner(defaults: RunToolOptions = {}): SwarmCliRunner {
  return {
    runTool: (name, args, opts = {}) => runTool(name, args, { ...defaults, ...opts }),
    listTools: () => listTools(defaults),
    version: () => version(defaults),
  };
}
