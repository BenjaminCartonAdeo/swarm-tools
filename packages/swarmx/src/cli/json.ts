import { DEFAULT_SWARM_BINARY } from "./constants";
import { redact } from "./redact";

import { isRecord } from "../workunit/commands/json";

import { CliError } from "./clierror";

/** Removes ANSI CSI/OSC sequences from CLI output. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, "")
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function invalidJsonError(tool: string, raw: string): CliError {
  const snippet = redact(raw.trim().slice(0, 400)).slice(0, 200);
  const suffix = snippet.length > 0 ? `: ${snippet}` : "";
  return new CliError("CliInvalidJson", tool, `swarm tool ${tool} returned invalid JSON${suffix}`);
}

/**
 * Extracts and parses the first balanced JSON object/array in `text`.
 *
 * ANSI sequences are stripped, banner noise before the payload is skipped and
 * trailing noise after the closing delimiter is ignored. Braces inside JSON
 * strings and escape sequences are respected.
 *
 * @param text - raw CLI stdout (possibly polluted by a banner).
 * @param tool - tool name used in the {@link CliError} when parsing fails.
 * @throws {@link CliError} with code `CliInvalidJson` when no valid JSON exists.
 */
export function parseLeadingJson(text: string, tool = DEFAULT_SWARM_BINARY): unknown {
  const clean = stripAnsi(text);
  let start = -1;
  for (let index = 0; index < clean.length; index += 1) {
    const char = clean[index];
    if (char === "{" || char === "[") {
      start = index;
      break;
    }
  }

  if (start === -1) {
    throw invalidJsonError(tool, clean);
  }

  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let index = start; index < clean.length; index += 1) {
    const char = clean[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === "{" || char === "[") {
      stack.push(char);
      continue;
    }

    if (char === "}" || char === "]") {
      const opened = stack.pop();
      const mismatched =
        (char === "}" && opened !== "{") || (char === "]" && opened !== "[");
      if (mismatched) {
        throw invalidJsonError(tool, clean);
      }

      if (stack.length === 0) {
        const candidate = clean.slice(start, index + 1);
        try {
          return JSON.parse(candidate) as unknown;
        } catch {
          throw invalidJsonError(tool, clean);
        }
      }
    }
  }

  throw invalidJsonError(tool, clean);
}

/** Kept as a named export for the CLI error parser; identical to the shared predicate. */
export const isPlainObject = isRecord;

/**
 * Minimally unwraps `{ok|success: boolean, data|result: payload}` envelopes.
 *
 * Unwrapping only happens when it cannot drop information: exactly one payload
 * key, exactly one boolean flag and no other keys. Everything else is returned
 * unchanged so no field is ever lost silently.
 */
export function normalisePayload(parsed: unknown): unknown {
  if (!isPlainObject(parsed)) {
    return parsed;
  }

  const keys = Object.keys(parsed);
  const payloadKeys = keys.filter((key) => key === "data" || key === "result");
  const flagKeys = keys.filter(
    (key) => (key === "ok" || key === "success") && typeof parsed[key] === "boolean",
  );
  const onlyKnownKeys = keys.every(
    (key) => key === "data" || key === "result" || key === "ok" || key === "success",
  );

  if (payloadKeys.length !== 1 || flagKeys.length !== 1 || !onlyKnownKeys) {
    return parsed;
  }

  return parsed[payloadKeys[0]];
}
