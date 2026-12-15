export { isRecord } from "../commands/json.js";

export function valueAsString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function valueAsNumber(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number(value);
  return null;
}
