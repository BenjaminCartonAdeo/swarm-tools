import { isRecord as isRecordValue } from "../commands/json.js";

/** Local contract wrapper delegating to the canonical JSON helper. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return isRecordValue(value);
}

export function valueAsString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function valueAsNumber(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number(value);
  return null;
}
