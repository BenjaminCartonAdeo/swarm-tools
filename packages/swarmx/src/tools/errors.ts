/**
 * Local tool error helpers, input parsing and stored-record guards shared by
 * the swarmx tool catalogue.
 *
 * Dependency rule: only `../types`, stateless helpers and no `catalog.ts`
 * import, so the module graph stays acyclic.
 */
import { LocalToolError } from "../types";
import { conflictAdvice } from "../workunit/next-actions";

function asArguments(input: unknown): Record<string, unknown> {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return {};
}

function requireStringInput(tool: string, input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new LocalToolError(tool, "invalid_input", `${key} must be a non-empty string`);
  }
  return value.trim();
}

function optionalStringInput(
  tool: string,
  input: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new LocalToolError(tool, "invalid_input", `${key} must be a string when provided`);
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function optionalNumberInput(
  tool: string,
  input: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new LocalToolError(tool, "invalid_input", `${key} must be a finite number when provided`);
  }
  return value;
}

function requireStringArrayInput(
  tool: string,
  input: Record<string, unknown>,
  key: string,
): string[] {
  const value = input[key];
  if (!Array.isArray(value)) {
    throw new LocalToolError(tool, "invalid_input", `${key} must be an array of strings`);
  }
  const strings = value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  if (strings.length !== value.length) {
    throw new LocalToolError(tool, "invalid_input", `${key} must contain only non-empty strings`);
  }
  return strings.map((entry) => entry.trim());
}

interface ParsedCell {
  readonly beadID?: string;
  readonly title: string;
  readonly files?: readonly string[];
  readonly tier?: "fast" | "medium" | "heavy";
}

function parseCells(input: Record<string, unknown>): ParsedCell[] {
  const raw = input.cells;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new LocalToolError("swarm_resolve_agent", "invalid_input", "cells must be a non-empty array");
  }
  return raw.map((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new LocalToolError("swarm_resolve_agent", "invalid_input", `cells[${index}] must be an object`);
    }
    const cell = entry as Record<string, unknown>;
    const title = cell.title;
    if (typeof title !== "string" || title.trim().length === 0) {
      throw new LocalToolError(
        "swarm_resolve_agent",
        "invalid_input",
        `cells[${index}].title must be a non-empty string`,
      );
    }
    const beadID = cell.bead_id;
    if (beadID !== undefined && (typeof beadID !== "string" || beadID.trim().length === 0)) {
      throw new LocalToolError(
        "swarm_resolve_agent",
        "invalid_input",
        `cells[${index}].bead_id must be a non-empty string when provided`,
      );
    }
    const files = cell.files;
    if (files !== undefined && (!Array.isArray(files) || files.some((file) => typeof file !== "string"))) {
      throw new LocalToolError(
        "swarm_resolve_agent",
        "invalid_input",
        `cells[${index}].files must be an array of strings when provided`,
      );
    }
    const tier = cell.tier;
    if (tier !== undefined && tier !== "fast" && tier !== "medium" && tier !== "heavy") {
      throw new LocalToolError(
        "swarm_resolve_agent",
        "invalid_input",
        `cells[${index}].tier must be fast, medium, or heavy when provided`,
      );
    }
    return {
      ...(beadID === undefined ? {} : { beadID: beadID as string }),
      title: title.trim(),
      ...(files === undefined ? {} : { files: (files as string[]).map((file) => file.trim()) }),
      ...(tier === undefined ? {} : { tier }),
    };
  });
}

function parseBackendJson(text: string): Record<string, unknown> | undefined {
  try {
    return asArguments(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

interface VerificationGateStep {
  readonly name: string;
  readonly passed: boolean;
  readonly skipped?: boolean;
  readonly skipReason?: string;
  readonly command?: string;
  readonly exitCode?: number;
  readonly output?: string;
}

/**
 * Receipt produced by the completion verification gate (`tsc` + related tests)
 * that the backend returns alongside a successful `swarm_complete`.
 *
 * Approval evidence, never a bypass: `passed` is the literal `true` so a
 * skipped gate (`{skipped:true}`) or a hollow payload can never satisfy it.
 */
interface VerificationGateReceipt {
  readonly passed: true;
  readonly summary: string;
  readonly steps: readonly VerificationGateStep[];
  readonly recordedAt: number;
}

function isVerificationGateReceipt(value: unknown): value is VerificationGateReceipt {
  const record = asArguments(value);
  return (
    record.passed === true &&
    typeof record.summary === "string" &&
    typeof record.recordedAt === "number" &&
    Array.isArray(record.steps) &&
    record.steps.length > 0 &&
    record.steps.some((step) => asArguments(step).skipped !== true) &&
    record.steps.every((step) => {
      const entry = asArguments(step);
      return entry.skipped === true || entry.passed === true;
    }) &&
    record.steps.every((step) => {
      const entry = asArguments(step);
      return (
        typeof entry.name === "string" &&
        typeof entry.passed === "boolean" &&
        (entry.skipped === undefined || typeof entry.skipped === "boolean") &&
        (entry.skipReason === undefined || typeof entry.skipReason === "string") &&
        (entry.command === undefined || typeof entry.command === "string") &&
        (entry.exitCode === undefined || typeof entry.exitCode === "number") &&
        (entry.output === undefined || typeof entry.output === "string")
      );
    })
  );
}

function parseBackendObject(output: unknown): Record<string, unknown> {
  if (typeof output === "string") {
    try {
      return asArguments(JSON.parse(output) as unknown);
    } catch {
      return {};
    }
  }
  return asArguments(output);
}

interface EpicChildCell {
  readonly id: string;
  readonly status: string;
  readonly title?: string;
  /** Hive close reason; distinguishes a closed-done cell from a NO-GO close. */
  readonly closedReason?: string;
}

function toEpicChildCell(value: unknown): EpicChildCell | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0) return undefined;
  if (typeof record.status !== "string") return undefined;
  return {
    id: record.id,
    status: record.status,
    ...(typeof record.title === "string" ? { title: record.title } : {}),
    ...(typeof record.closed_reason === "string" ? { closedReason: record.closed_reason } : {}),
  };
}

/** Accepts a JSON string, a bare array or a `{ cells: [...] }` envelope. */
function parseEpicCells(output: unknown): EpicChildCell[] {
  let parsed = output;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return [];
    }
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as Record<string, unknown>).cells)
      ? ((parsed as Record<string, unknown>).cells as unknown[])
      : [];
  return rows
    .map(toEpicChildCell)
    .filter((cell): cell is EpicChildCell => cell !== undefined);
}

function nativeConflict(tool: string, error: unknown): LocalToolError {
  if (error instanceof LocalToolError) return error;
  const advice = conflictAdvice(error);
  return new LocalToolError(tool, "conflict", advice.message, advice.nextActions);
}

export {
  asArguments,
  isVerificationGateReceipt,
  nativeConflict,
  optionalNumberInput,
  optionalStringInput,
  parseBackendJson,
  parseBackendObject,
  parseCells,
  parseEpicCells,
  requireStringArrayInput,
  requireStringInput,
  toEpicChildCell,
};
export type { EpicChildCell, ParsedCell, VerificationGateReceipt, VerificationGateStep };
