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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses a JSON text, reporting failure instead of throwing. */
function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/**
 * Normalises an already-parsed payload: a bare array, `{ issues: [...] }`, or a
 * single issue. Returns `undefined` when the value does not describe issues.
 */
function normalizeParsed(parsed: unknown): unknown[] | undefined {
  if (Array.isArray(parsed)) return parsed;
  if (isRecord(parsed)) {
    const issues = parsed.issues;
    return Array.isArray(issues) ? issues : undefined;
  }
  return undefined;
}

/**
 * Parses the stored shapes defensively; malformed text stays visible.
 *
 * A real production payload is double-encoded: the tool schema declares
 * `issues` as a JSON string, the executor forwards it raw and the plan runs
 * `canonicalJson` over it, so the column holds `"\"[{...}]\""`. Unwrapping one
 * layer yields a JSON *string*; when that string itself parses to an array (or
 * `{ issues: [...] }`) it is the real issue list and is used as such.
 */
function parseIssues(raw: string | null | undefined): unknown[] {
  if (raw === null || raw === undefined) return [];
  const text = raw.trim();
  if (text.length === 0) return [];
  const outer = tryParse(text);
  if (!outer.ok) {
    // swarmx: intentional-swallow malformed stored feedback — keep it as text
    return [text];
  }
  const parsed = outer.value;
  if (Array.isArray(parsed)) return parsed;
  if (isRecord(parsed)) {
    const issues = parsed.issues;
    if (Array.isArray(issues)) return issues;
    return [parsed];
  }
  if (parsed === null) return [];
  if (typeof parsed === "string") {
    // A quoted "null"/"[]" arrives when a string was fed through canonical JSON.
    if (parsed.trim() === "null" || parsed.trim() === "[]") return [];
    // The double-encoded production shape: the string is itself the issues JSON.
    const inner = tryParse(parsed);
    if (inner.ok) {
      const issues = normalizeParsed(inner.value);
      if (issues !== undefined) return issues;
    }
    return [parsed];
  }
  return [parsed];
}

/** Falls back to a serialized prefix when a single issue blows the bound alone. */
function serializedPrefix(serialized: string): unknown[] {
  for (let end = Math.min(serialized.length, REVIEW_FEEDBACK_MAX_CHARS); end > 0; end -= 1) {
    const candidate = [serialized.slice(0, end)];
    if (JSON.stringify(candidate).length <= REVIEW_FEEDBACK_MAX_CHARS) return candidate;
  }
  return [];
}

interface TruncationResult {
  readonly issues: unknown[];
  readonly truncated: boolean;
  readonly droppedCount: number;
}

/** Keeps the largest prefix of `issues` whose serialized form fits the bound. */
function truncateIssues(issues: unknown[]): TruncationResult {
  const serialized = JSON.stringify(issues);
  if (serialized.length <= REVIEW_FEEDBACK_MAX_CHARS) {
    return { issues, truncated: false, droppedCount: 0 };
  }
  const kept: unknown[] = [];
  for (const issue of issues) {
    const candidate = [...kept, issue];
    if (JSON.stringify(candidate).length > REVIEW_FEEDBACK_MAX_CHARS) break;
    kept.push(issue);
  }
  if (kept.length > 0) {
    return { issues: kept, truncated: true, droppedCount: issues.length - kept.length };
  }
  // A single oversized issue collapses to its serialized prefix, never to nothing.
  const prefix = serializedPrefix(serialized);
  return { issues: prefix, truncated: true, droppedCount: issues.length - prefix.length };
}

/**
 * Normalises the review feedback of one unit.
 *
 * @param unit - the unit (or a projection holding at least the review fields).
 * @returns `null` when there is neither a verdict nor a usable payload.
 */
export function readReviewFeedback(unit: ReviewFeedbackSource): ReviewFeedback | null {
  const verdict =
    typeof unit.review_verdict === "string" && unit.review_verdict.length > 0
      ? unit.review_verdict
      : null;
  const issues = parseIssues(unit.review_feedback_json);
  if (verdict === null && issues.length === 0) return null;
  const truncated = truncateIssues(issues);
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
