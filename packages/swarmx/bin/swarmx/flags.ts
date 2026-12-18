/**
 * Shared argv parsing and lifecycle error mapping for the swarmx CLI.
 *
 * Installer flags (`parseArgs`) and lifecycle flags (`parseLifecycleFlags`)
 * stay separate parsers: they reject different inputs and the lifecycle
 * commands are CLI-only. Error mapping turns a thrown lifecycle error into the
 * `{code, exit}` pair the CLI prints (0 success, 1 refusal, 2 usage).
 */

export class UsageError extends Error {}

export type LifecycleErrorCode =
  | "usage_error"
  | "live_mission"
  | "fence_conflict"
  | "forced_close_not_allowed"
  | "claim_conflict"
  | "not_found"
  | "illegal_transition"
  | "internal_error";

export interface LifecycleFlags {
  positional: string[];
  values: Map<string, string>;
  bools: Set<string>;
  json: boolean;
}

export function parseLifecycleFlags(argv: string[], valueFlags: string[], boolFlags: string[]): LifecycleFlags {
  const flags: LifecycleFlags = { positional: [], values: new Map(), bools: new Set(), json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      flags.json = true;
    } else if (valueFlags.includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} requires a value`);
      if (flags.values.has(arg)) throw new UsageError(`${arg} given twice`);
      flags.values.set(arg, value);
      i += 1;
    } else if (boolFlags.includes(arg)) {
      flags.bools.add(arg);
    } else if (arg.startsWith("-")) {
      throw new UsageError(`Unknown option ${arg}`);
    } else {
      flags.positional.push(arg);
    }
  }
  return flags;
}

export function lifecycleErrorCode(error: unknown): { code: LifecycleErrorCode; exit: number } {
  if (error instanceof UsageError) return { code: "usage_error", exit: 2 };
  const name = error instanceof Error ? error.name : "";
  switch (name) {
    case "InvalidRevokeReasonError":
      return { code: "usage_error", exit: 2 };
    case "LiveMissionError":
      return { code: "live_mission", exit: 1 };
    case "FenceConflictError":
    case "MissionFenceConflictError":
      return { code: "fence_conflict", exit: 1 };
    case "ForcedCloseNotAllowedError":
      return { code: "forced_close_not_allowed", exit: 1 };
    case "EffectClaimConflictError":
      return { code: "claim_conflict", exit: 1 };
    case "EffectNotFoundError":
    case "WorkUnitNotFoundError":
    case "ReviewFeedbackNotFoundError":
      return { code: "not_found", exit: 1 };
    case "IllegalTransitionError":
      return { code: "illegal_transition", exit: 1 };
    default:
      return { code: "internal_error", exit: 1 };
  }
}

export interface ParsedArgs {
  command?: string;
  global: boolean;
  target?: string;
  dir?: string;
  assetsDir?: string;
  version?: string;
  json: boolean;
  help: boolean;
  showVersion: boolean;
  installDeps: boolean;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    global: false,
    json: false,
    help: false,
    showVersion: false,
    installDeps: false,
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--global" || arg === "-g") {
      parsed.global = true;
    } else if (arg === "--install-deps") {
      parsed.installDeps = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--version" || arg === "-v") {
      parsed.showVersion = true;
    } else if (arg === "--target" || arg === "--dir" || arg === "--opencode-dir" || arg === "--target-dir" || arg === "--path" || arg === "-t") {
      parsed.target = argv[++i];
    } else if (arg === "--assets-dir") {
      parsed.assetsDir = argv[++i];
    } else if (arg === "--version-override") {
      parsed.version = argv[++i];
    } else if (arg.startsWith("--target=")) {
      parsed.target = arg.slice("--target=".length);
    } else if (arg.startsWith("--dir=")) {
      parsed.dir = arg.slice("--dir=".length);
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    }
  }
  if (positional.length > 0) parsed.command = positional[0];
  if (parsed.dir && !parsed.target) parsed.target = parsed.dir;
  return parsed;
}
