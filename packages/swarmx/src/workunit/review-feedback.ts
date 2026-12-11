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

/** Parses the four stored shapes defensively; malformed text stays visible. */
function parseIssues(raw: string | null | undefined): unknown[] {
  if (raw === null || raw === undefined) return [];
  const text = raw.trim();
  if (text.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // swarmx: intentional-swallow malformed stored feedback — keep it as text
    return [text];
  }
  if (Array.isArray(parsed)) return parsed;
  if (isRecord(parsed)) {
    const issues = parsed.issues;
    return Array.isArray(issues) ? issues : [parsed];
  }
  if (parsed === null) return [];
  // A quoted "null"/"[]" arrives when a string was fed through canonical JSON.
  if (typeof parsed === "string" && (parsed.trim() === "null" || parsed.trim() === "[]")) return [];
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

/** Keeps the largest prefix of `issues` whose serialized form fits the bound. */
function truncateIssues(issues: unknown[]): unknown[] {
  const serialized = JSON.stringify(issues);
  if (serialized.length <= REVIEW_FEEDBACK_MAX_CHARS) return issues;
  const kept: unknown[] = [];
  for (const issue of issues) {
    const candidate = [...kept, issue];
    if (JSON.stringify(candidate).length > REVIEW_FEEDBACK_MAX_CHARS) break;
    kept.push(issue);
  }
  return kept.length > 0 ? kept : serializedPrefix(serialized);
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
  const feedback: { verdict: string; issues: readonly unknown[]; at?: number } = {
    verdict: verdict ?? UNKNOWN_VERDICT,
    issues: truncateIssues(issues),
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
