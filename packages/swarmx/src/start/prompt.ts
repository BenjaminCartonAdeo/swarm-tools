/**
 * Worker prompt rendering for `swarm_start_mission` (Lot 3).
 *
 * Composes the existing subtask renderer (`roster.ts`) with the two sections
 * the coordinator contract needs: the long-command rule and the router
 * `[acceptance]` grammar. The cell marker itself stays owned by
 * {@link cellMarker} so every renderer and the dispatch gate agree byte for
 * byte.
 */

import {
  BROKER_COMPLETION_CONTRACT,
  RenderPromptError,
  cellMarker,
  renderSubtaskPrompt,
  type AgentProtocolMode,
} from "../roster.js";
import type { Acceptance, CellSpec, Violation } from "./types.js";

/** Canonicalizes a prompt for byte comparison (`\r\n` → `\n`, then trailing whitespace). */
export function normalizePrompt(text: string): string {
  return text.replace(/\r\n/g, "\n").trimEnd();
}

export { cellMarker };

/** First tokens an acceptance command may start with. */
const ALLOWED_HEADS: ReadonlySet<string> = new Set([
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "node",
  "tsc",
  "tsx",
  "vitest",
  "jest",
  "eslint",
  "prettier",
  "pytest",
]);

/** `uv` is accepted only as `uv run pytest`. */
const UV_HEAD = "uv";
const UV_PREFIX = ["uv", "run", "pytest"] as const;

/** Shell chaining, redirection, substitution or newline. */
const SHELL_META = /[;|&<>`$\n\r]/;

const SINGLE_TOKEN = /^\S+$/;

const ALLOWED_SUMMARY = [...ALLOWED_HEADS, "uv run pytest"].join(" ");

/**
 * Value of the reference-mode default.
 *
 * The Task 4 spike measured `router-sees-gate-prompt: no`
 * (docs/spikes/hook-order.md), so the prompt is not written a second time for
 * the router unless the measurement changes.
 */
export const DEFAULT_PROMPT_REFERENCE_MODE = false;

/**
 * Whether the rendered prompt must also be handed to the model router.
 *
 * `SWARMX_PROMPT_REFERENCE=1|0` overrides the measured default; any other
 * value is ignored rather than guessed.
 */
export function promptReferenceMode(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.SWARMX_PROMPT_REFERENCE;
  if (raw === "1") return true;
  if (raw === "0") return false;
  return DEFAULT_PROMPT_REFERENCE_MODE;
}

function rejection(command: string, detail: string): Violation {
  return {
    code: "acceptance_command_not_allowed",
    cells: [],
    message: `${detail} (command ${JSON.stringify(command)}); allowed: ${ALLOWED_SUMMARY}, uv run pytest`,
  };
}

/** Why `command` is not an acceptable acceptance command, or `undefined`. */
function commandProblem(command: string): string | undefined {
  const trimmed = command.trim();
  if (trimmed.length === 0) return "an acceptance command must not be blank";
  if (SHELL_META.test(trimmed)) {
    return "an acceptance command must not use shell chaining, redirection, substitution or newlines";
  }

  const tokens = trimmed.split(/\s+/);
  const head = tokens[0] ?? "";
  if (head === UV_HEAD) {
    const isUvPytest =
      tokens.length >= UV_PREFIX.length &&
      UV_PREFIX.every((token, index) => tokens[index] === token);
    return isUvPytest ? undefined : "uv is only allowed as `uv run pytest`";
  }
  return ALLOWED_HEADS.has(head) ? undefined : "the first token is not an allowlisted binary";
}

/**
 * Renders the router acceptance vocabulary for one cell.
 *
 * Violations are returned, never thrown: a rejected `run` command drops its
 * `check: run` line and the remaining checks are still emitted so the mission
 * response can list every problem at once.
 */
export function renderAcceptanceBlock(acceptance: Acceptance): {
  block: string;
  violations: Violation[];
} {
  const lines: string[] = [];
  const violations: Violation[] = [];

  if (acceptance.tests === true) lines.push("check: testsPass");
  if (acceptance.build === true) lines.push("check: buildPasses");
  if (acceptance.lint === true) lines.push("check: lintClean");
  for (const file of acceptance.files ?? []) {
    const path = file.trim();
    if (path.length > 0) lines.push(`check: fileExists path=${path}`);
  }

  for (const run of acceptance.run ?? []) {
    const problem = commandProblem(run.command);
    if (problem !== undefined) {
      violations.push(rejection(run.command, problem));
      continue;
    }
    if (!SINGLE_TOKEN.test(run.expect.trim())) {
      violations.push(rejection(run.command, "expect must be a single token"));
      continue;
    }
    lines.push(`check: run command="${run.command.trim()}" expect=${run.expect.trim()}`);
  }

  const criteria = acceptance.criteria?.trim();
  if (criteria !== undefined && criteria.length > 0) lines.push(`criteria: ${criteria}`);

  if (lines.length === 0) return { block: "", violations };
  return { block: ["[acceptance]", ...lines, "[/acceptance]"].join("\n"), violations };
}

/** Placeholder file entry for cells that touch no file (research, audit, publish). */
const NO_FILES_ENTRY = "(this cell touches no file — report the paths you read)";

const LONG_COMMANDS_SECTION = [
  "Long commands:",
  "- Pass a timeout at least as long as the expected duration: 600000 ms for JVM builds, " +
    "and the same rule for any slow suite. Or wait for the command explicitly.",
  "- Never end the turn while a command is still running.",
].join("\n");

function requirePositiveInt(field: "attempt" | "perCellIterations", value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RenderPromptError(field, `${field} must be a positive integer, got ${value}`);
  }
  return value;
}

/**
 * Renders the complete worker prompt for one cell.
 *
 * The output is deterministic for a given input (no clock, no randomness) so
 * the prompt gate can compare it byte for byte. `attempt` and
 * `perCellIterations` come from the mission budget; the retry line never
 * carries a typed ceiling.
 */
export function renderCellPrompt(input: {
  spec: CellSpec;
  cellId: string;
  epicId: string;
  workerProtocol: string;
  protocolMode?: AgentProtocolMode;
  perCellIterations: number;
  attempt: number;
  sharedContext?: string;
}): string {
  const attempt = requirePositiveInt("attempt", input.attempt);
  const perCellIterations = requirePositiveInt(
    "perCellIterations",
    input.perCellIterations,
  );
  // Broker cells do not require swarm tools: render the broker completion
  // contract instead of the native swarm worker protocol. Native is the default;
  // a refused agent never gets a prompt (creation fails before rendering).
  const protocolMode = input.protocolMode ?? "native";
  if (protocolMode === "refused") {
    throw new RenderPromptError(
      "protocolMode",
      "a refused agent (hidden, primary or absent from the roster) cannot receive a worker prompt; assign a dispatchable subagent",
    );
  }
  const protocol =
    protocolMode === "broker" ? BROKER_COMPLETION_CONTRACT : input.workerProtocol;

  const base = renderSubtaskPrompt({
    cellID: input.cellId,
    epicID: input.epicId,
    agent: input.spec.agent ?? "",
    title: input.spec.title,
    description: input.spec.description,
    files: input.spec.files.length > 0 ? input.spec.files : [NO_FILES_ENTRY],
    sharedContext: input.sharedContext,
    protocol,
  });

  const sections: string[] = [base, "", LONG_COMMANDS_SECTION, "", `RETRY ${attempt}/${perCellIterations}`];

  const acceptance = input.spec.acceptance;
  if (acceptance !== undefined) {
    const { block } = renderAcceptanceBlock(acceptance);
    if (block.length > 0) sections.push("", block);
  }

  return sections.join("\n");
}
