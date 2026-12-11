/**
 * Thin wrappers around the `swarm` CLI.
 *
 * Every tool call and memory operation shells out to the CLI; the plugin
 * itself holds no database logic.
 */
import { execFileSync } from "child_process";

const TOOL_TIMEOUT_MS = 300000;
const MEMORY_TIMEOUT_MS = 30000;

/** Global project key for system-wide memory (set via config). */
let globalProjectKey: string | null = null;

export function setGlobalProjectKey(path: string | null): void {
  globalProjectKey = path;
}

export function getGlobalProjectKey(): string | null {
  return globalProjectKey;
}

export function executeSwarmTool(name: string, args: Record<string, unknown>): string {
  try {
    const argsJson = JSON.stringify(args);
    const output = execFileSync("swarm", ["tool", name, "--json", argsJson], {
      encoding: "utf-8",
      timeout: TOOL_TIMEOUT_MS,
      env: process.env,
    });
    return output;
  } catch (error) {
    const err = error as { stdout?: string; message?: string; code?: string };
    if (err.stdout) return err.stdout;
    return JSON.stringify({ error: err.message || String(error) });
  }
}

export interface MemoryResponse {
  success: boolean;
  data?: unknown;
  error?: string;
  results?: MemoryResult[];
}

export interface MemoryResult {
  memory: {
    id: string;
    content: string;
    metadata?: { tags?: string[] };
    collection?: string;
    createdAt?: string;
    confidence?: number;
    decayTier?: string;
  };
  score: number;
  matchType: string;
}

export function swarmMemory(action: string, args: Record<string, unknown>): MemoryResponse {
  try {
    const cmdArgs = ["memory", action];
    if (action === "store" && args.information) {
      cmdArgs.push(String(args.information));
      if (args.tags) cmdArgs.push("--tags", String(args.tags));
    } else if (action === "find" && args.query) {
      cmdArgs.push(String(args.query));
      if (args.limit) cmdArgs.push("--limit", String(args.limit));
    }
    cmdArgs.push("--json");

    const output = execFileSync("swarm", cmdArgs, {
      encoding: "utf-8",
      timeout: MEMORY_TIMEOUT_MS,
      // Use global project path as cwd for system-wide memory
      cwd: globalProjectKey || undefined,
      env: { ...process.env, PATH: `${process.env.HOME}/.bun/bin:${process.env.PATH}` },
    });
    return JSON.parse(output);
  } catch (error) {
    const err = error as { stdout?: string; message?: string };
    if (err.stdout) {
      try { return JSON.parse(err.stdout); } catch { /* ignore */ }
    }
    return { success: false, error: err.message || String(error) };
  }
}
