/**
 * Parser for the raw argument string the `/swarmx` command forwards.
 *
 * Pure and total: it never throws, collects every problem in `errors`, and
 * still returns the flags it could read so the tool can report all of them at
 * once. Task 17 owns semantics; this file only maps argv text to `StartFlags`.
 */
import type { StartFlags } from "./types.js";

const BOOLEAN_FLAGS = {
  "--fast": "fast",
  "--auto": "auto",
  "--confirm-only": "confirmOnly",
  "--grill": "grill",
  "--accept-risk": "acceptRisk",
} as const satisfies Record<string, keyof StartFlags>;

const NUMERIC_FLAGS = {
  "--max-spawns": "maxSpawns",
  "--max-iterations": "maxIterations",
} as const satisfies Record<string, "maxSpawns" | "maxIterations">;

const JIRA_KEY = /^[A-Z][A-Z0-9]+-\d+$/;
const POSITIVE_INTEGER = /^[1-9]\d*$/;

interface TokenizeResult {
  tokens: string[];
  error?: string;
}

/** Splits on whitespace, honouring single and double quotes (quotes are dropped). */
function tokenize(raw: string): TokenizeResult {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  let quote: '"' | "'" | null = null;

  for (const char of raw) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
      started = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }

  if (quote !== null) return { tokens, error: "unterminated quote in arguments" };
  if (started) tokens.push(current);
  return { tokens };
}

function splitFlag(token: string): { name: string; value?: string } {
  const equals = token.indexOf("=");
  if (equals < 0) return { name: token };
  return { name: token.slice(0, equals), value: token.slice(equals + 1) };
}

/**
 * `--auto` implies `fast`; `--auto` and `--confirm-only` are mutually exclusive
 * because one means "create without asking" and the other "ask exactly once".
 */
export function parseStartFlags(rawArgs: string): { flags: StartFlags; task: string; errors: string[] } {
  const flags: StartFlags = {
    fast: false,
    auto: false,
    confirmOnly: false,
    grill: false,
    acceptRisk: false,
  };
  const errors: string[] = [];
  const taskTokens: string[] = [];

  const tokenized = tokenize(rawArgs);
  if (tokenized.error !== undefined) errors.push(tokenized.error);
  const tokens = tokenized.tokens;

  /** Takes the value for a flag: inline `=value` first, else the next bare token. */
  const takeValue = (token: string, name: string, index: number): { value?: string; next: number } => {
    const inline = splitFlag(token).value;
    if (inline !== undefined) return { value: inline, next: index + 1 };
    const candidate = tokens[index + 1];
    if (candidate === undefined || candidate.startsWith("--")) {
      errors.push(`${name} requires a value`);
      return { next: index + 1 };
    }
    return { value: candidate, next: index + 2 };
  };

  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (!token.startsWith("--")) {
      taskTokens.push(token);
      index += 1;
      continue;
    }

    const { name } = splitFlag(token);

    if (name in BOOLEAN_FLAGS) {
      const key = BOOLEAN_FLAGS[name as keyof typeof BOOLEAN_FLAGS];
      if (splitFlag(token).value !== undefined) {
        errors.push(`${name} does not take a value`);
        index += 1;
        continue;
      }
      flags[key] = true;
      index += 1;
      continue;
    }

    if (name in NUMERIC_FLAGS) {
      const key = NUMERIC_FLAGS[name as keyof typeof NUMERIC_FLAGS];
      const taken = takeValue(token, name, index);
      index = taken.next;
      if (taken.value === undefined) continue;
      if (!POSITIVE_INTEGER.test(taken.value)) {
        errors.push(`${name} must be a positive integer, got "${taken.value}"`);
        continue;
      }
      flags[key] = Number(taken.value);
      continue;
    }

    if (name === "--jira") {
      const taken = takeValue(token, name, index);
      index = taken.next;
      if (taken.value === undefined) continue;
      if (!JIRA_KEY.test(taken.value)) {
        errors.push(`--jira expects a key like SPOM-5988, got "${taken.value}"`);
        continue;
      }
      flags.jiraKey = taken.value;
      continue;
    }

    errors.push(`unknown flag ${name}`);
    index += 1;
  }

  if (flags.auto && flags.confirmOnly) {
    errors.push("--auto cannot be combined with --confirm-only");
  }
  if (flags.auto) flags.fast = true;

  return { flags, task: taskTokens.join(" "), errors };
}
