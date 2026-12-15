/**
 * JSON-schema builders shared by the spec lists (`specs.ts`,
 * `specs-proxied.ts`).
 *
 * Split out of `specs.ts` verbatim (Task 6); behaviour unchanged.
 */
import type { ToolSpec } from "../types";

export type JsonSchema = Record<string, unknown>;
export type Properties = Record<string, JsonSchema>;

export function withDescription(schema: JsonSchema, description?: string): JsonSchema {
  return description === undefined ? schema : { ...schema, description };
}

/** `string` property with optional JSON Schema constraints (`minLength`, …). */
export function str(description?: string, constraints: JsonSchema = {}): JsonSchema {
  return withDescription({ type: "string", ...constraints }, description);
}

/**
 * `number` property with optional JSON Schema constraints (`minimum`, …).
 * `{ integer: true }` maps to the JSON Schema `integer` type.
 */
export function num(description?: string, constraints: JsonSchema = {}): JsonSchema {
  const { integer, ...rest } = constraints;
  return withDescription({ type: integer === true ? "integer" : "number", ...rest }, description);
}

/** `boolean` property. */
export function bool(description?: string): JsonSchema {
  return withDescription({ type: "boolean" }, description);
}

/** `string` property restricted to a closed enum. */
export function enumOf(values: readonly string[], description?: string): JsonSchema {
  return withDescription({ type: "string", enum: [...values] }, description);
}

/** `array` property. */
export function arr(items: JsonSchema, description?: string): JsonSchema {
  return withDescription({ type: "array", items }, description);
}

/** Closed nested object (mirrors Zod's default unknown-key stripping). */
export function obj(properties: Properties = {}, required: readonly string[] = []): JsonSchema {
  return { type: "object", properties, required: [...required], additionalProperties: false };
}

/**
 * Open-keyed map whose every value matches `value`.
 *
 * Per-cell decisions are keyed by cell key, so the shape cannot be a closed
 * `obj`: a closed schema both rejects the map and demands keys that only exist
 * per cell.
 */
export function record(value: JsonSchema, description?: string): JsonSchema {
  return withDescription({ type: "object", additionalProperties: value }, description);
}

/** Closed tool input schema. */
export function inputSchema(properties: Properties = {}, required: readonly string[] = []): JsonSchema {
  return { type: "object", properties, required: [...required], additionalProperties: false };
}

export function backend(
  name: string,
  description: string,
  properties: Properties = {},
  required: readonly string[] = [],
): ToolSpec {
  return {
    name,
    description,
    inputSchema: inputSchema(properties, required),
    kind: "backend",
    status: "active",
    backendName: name,
  };
}

export function alias(
  name: string,
  description: string,
  backendName: string,
  properties: Properties = {},
  required: readonly string[] = [],
): ToolSpec {
  return {
    name,
    description,
    inputSchema: inputSchema(properties, required),
    kind: "backend",
    status: "alias",
    backendName,
  };
}

export function local(
  name: string,
  description: string,
  properties: Properties = {},
  required: readonly string[] = [],
): ToolSpec {
  return { name, description, inputSchema: inputSchema(properties, required), kind: "local", status: "active" };
}

export function deprecated(
  name: string,
  description: string,
  deprecatedReason: string,
  properties: Properties = {},
  required: readonly string[] = [],
): ToolSpec {
  return {
    name,
    description,
    inputSchema: inputSchema(properties, required),
    kind: "backend",
    status: "deprecated",
    deprecatedReason,
  };
}

export const PRIORITY: JsonSchema = { minimum: 0, maximum: 3 };
export const CELL_STATUS = ["open", "in_progress", "blocked", "closed"] as const;
export const WORK_ITEM_TYPE = ["bug", "feature", "task", "epic", "chore"] as const;

