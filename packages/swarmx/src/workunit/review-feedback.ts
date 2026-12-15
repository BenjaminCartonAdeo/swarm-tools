/**
 * Reads the review feedback a reviewer left on a work unit.
 *
 * The ledger stores the reviewer's issues in `review_feedback_json`, written by
 * `reviewEffectPlan`. Real payloads come in four shapes: a bare JSON array, an
 * object `{ issues: [...] }`, the literal string `"null"` (the canonical JSON of
 * `null`), or a SQL `NULL`. This reader normalises all four so callers never
 * have to guess, and truncates the serialized issues to
 * {@link REVIEW_FEEDBACK_MAX_CHARS} characters — keeping the prefix, never
 * dropping the field.
 */

import { isRecord } from "./commands/json.js";

/** Upper bound, in characters, of the serialized `issues` payload. */
export const REVIEW_FEEDBACK_MAX_CHARS = 2_000;

/** Verdict reported when feedback exists but no verdict was recorded. */
export const UNKNOWN_VERDICT = "unknown";

/** Normalised review feedback, as surfaced on per-cell views and next actions. */
export interface ReviewFeedback {
  readonly verdict: string;
  readonly issues: readonly unknown[];
  /** True when the payload exceeded {@link REVIEW_FEEDBACK_MAX_CHARS} and was cut. */
  readonly truncated: boolean;
  /** How many issues the bound forced out, when at least one was dropped. */
  readonly dropped_count?: number;
  /** Ledger update time, the closest proxy for when the review landed. */
  readonly at?: number;
}

/**
 * The fields {@link readReviewFeedback} needs. Structural on purpose: callers
 * that only hold a state snapshot can pass an object without the full unit.
 */
export type ReviewFeedbackSource = Readonly<{
  review_verdict?: string | null;
  review_feedback_json?: string | null;
  updated_at?: number;
}>;

const ISSUE_TEXT_KEYS = ["message", "description", "summary", "issue", "title", "reason"] as const;

/** Parses a JSON text, reporting failure instead of throwing. */
function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

type UnwrappedJson =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly text: string };

/** Unwraps up to two JSON string layers, keeping malformed text as-is. */
function unwrapJson(text: string): UnwrappedJson {
  let value: unknown = text;
  for (let depth = 0; depth < 2 && typeof value === "string"; depth += 1) {
    const parsed = tryParse(value);
    if (!parsed.ok) {
      // swarmx: intentional-swallow malformed stored feedback — keep it as text
      return { ok: false, text: value };
    }
    value = parsed.value;
  }
  return { ok: true, value };
}

/** Normalises the parsed payload into the issue list callers expect. */
function normalizeFeedbackValue(value: unknown): unknown[] {
  if (value === null) return [];
  if (Array.isArray(value)) return value;
  if (isRecord(value)) {
    return Array.isArray(value.issues) ? value.issues : [value];
  }
  return [value];
}

/**
 * Parses the stored shapes defensively; malformed text stays visible.
 *
 * A real production payload is double-encoded: the tool schema declares
 * `issues` as a JSON string, the executor forwards it raw and the plan runs
 * `canonicalJson` over it, so the column holds `"\"[{...}]\""`. Unwrapping one
 * layer yields a JSON *string*; when that string itself parses to an array (or
 * `{ issues: [...] }`) it is the real issue list and is used as such.
 *
 * Accepts an already-parsed issue array as well, so callers validating tool
 * input and callers reading the stored column share one normalisation.
 */
export function parseFeedbackIssues(raw: unknown): unknown[] {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return [];
  const text = raw.trim();
  if (text.length === 0) return [];
  const unwrapped = unwrapJson(text);
  return unwrapped.ok ? normalizeFeedbackValue(unwrapped.value) : [unwrapped.text];
}

/** Options controlling the serialization bound of {@link readReviewFeedback}. */
export interface ReviewFeedbackReadOptions {
  /**
   * Maximum serialized length of `issues`; defaults to
   * {@link REVIEW_FEEDBACK_MAX_CHARS}. Pass `null` for the full, unbounded list
   * (used by the retry prompt, which must carry every correction).
   */
  readonly maxChars?: number | null;
}

/** Keeps the longest prefix of `serialized` that fits the bound as a one-issue array. */
function serializedPrefix(serialized: string, maxChars: number): unknown[] {
  let used = 4; // brackets plus the quotes around the string
  let end = 0;
  for (const char of serialized) {
    // `serialized` comes from JSON.stringify, so only quotes and backslashes escape.
    const cost = char === '"' || char === "\\" ? 2 : 1;
    if (used + cost > maxChars) break;
    used += cost;
    end += char.length;
  }
  return end === 0 ? [] : [serialized.slice(0, end)];
}

interface TruncationResult {
  readonly issues: unknown[];
  readonly truncated: boolean;
  readonly droppedCount: number;
}

/** Keeps the largest prefix of `issues` whose serialized form fits the bound. */
function truncateIssues(issues: unknown[], maxChars: number | null): TruncationResult {
  if (maxChars === null) return { issues, truncated: false, droppedCount: 0 };
  const serialized = JSON.stringify(issues);
  if (serialized.length <= maxChars) {
    return { issues, truncated: false, droppedCount: 0 };
  }
  const kept: unknown[] = [];
  for (const issue of issues) {
    const candidate = [...kept, issue];
    if (JSON.stringify(candidate).length > maxChars) break;
    kept.push(issue);
  }
  if (kept.length > 0) {
    return { issues: kept, truncated: true, droppedCount: issues.length - kept.length };
  }
  // A single oversized issue collapses to its serialized prefix, never to nothing.
  const prefix = serializedPrefix(serialized, maxChars);
  return { issues: prefix, truncated: true, droppedCount: issues.length - prefix.length };
}

/**
 * Normalises the review feedback of one unit.
 *
 * @param unit - the unit (or a projection holding at least the review fields).
 * @param options - optional serialization bound (defaults to
 *   {@link REVIEW_FEEDBACK_MAX_CHARS}; `maxChars: null` keeps every issue).
 * @returns `null` when there is neither a verdict nor a usable payload.
 */
export function readReviewFeedback(
  unit: ReviewFeedbackSource,
  options: ReviewFeedbackReadOptions = {},
): ReviewFeedback | null {
  const verdict =
    typeof unit.review_verdict === "string" && unit.review_verdict.length > 0
      ? unit.review_verdict
      : null;
  const issues = parseFeedbackIssues(unit.review_feedback_json);
  if (verdict === null && issues.length === 0) return null;
  const maxChars = options.maxChars === undefined ? REVIEW_FEEDBACK_MAX_CHARS : options.maxChars;
  const truncated = truncateIssues(issues, maxChars);
  const feedback: {
    verdict: string;
    issues: readonly unknown[];
    truncated: boolean;
    dropped_count?: number;
    at?: number;
  } = {
    verdict: verdict ?? UNKNOWN_VERDICT,
    issues: truncated.issues,
    truncated: truncated.truncated,
    ...(truncated.droppedCount > 0 ? { dropped_count: truncated.droppedCount } : {}),
  };
  return typeof unit.updated_at === "number" ? { ...feedback, at: unit.updated_at } : feedback;
}

/**
 * Human-readable text of the first issue, used by `next_actions` to name what
 * the retry must fix.
 */
export function firstIssueText(issues: readonly unknown[]): string | undefined {
  const [first] = issues;
  if (first === undefined || first === null) return undefined;
  if (typeof first === "string") return first.length === 0 ? undefined : first;
  if (isRecord(first)) {
    for (const key of ISSUE_TEXT_KEYS) {
      const value = first[key];
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  return JSON.stringify(first) ?? String(first);
}
