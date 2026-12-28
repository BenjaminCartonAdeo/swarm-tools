/**
 * Failure taxonomy shared by dispatch settlement and idle handling.
 *
 * Priority is strict: contract > environment_blocked > transient > terminal.
 * `environment_blocked` wins over `transient` (e.g. a 401 provider auth error
 * that also carries a 429 rate-limit notice is blocked, not retried).
 *
 * `contract` is never retried (the prompt/result contract is broken);
 * `environment_blocked` is never retried until the host prerequisite is fixed;
 * `transient` may be retried with backoff; `terminal` is the fallback.
 */
export type FailureClass = "contract" | "environment_blocked" | "transient" | "terminal";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEmptyContent(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "string") return value.trim().length === 0;
  return false;
}

function hasEmptyContent(record: Record<string, unknown>): boolean {
  return "content" in record && isEmptyContent(record.content);
}

/** Semantics selector for {@link isIdleFailedEmptyResult}. */
export interface IdleFailureSemantics {
  /** Accept a bare `outcome: "failed"` without an `idle_outcome` marker. */
  readonly acceptBareOutcome: boolean;
  /** Traverse a `cause` field in addition to the standard payload keys. */
  readonly followCause: boolean;
  /** Recognize quoted JSON keys in serialized payloads. */
  readonly quotedKeys: boolean;
}

const FAILURE_CLASS_SEMANTICS: IdleFailureSemantics = {
  acceptBareOutcome: true,
  followCause: true,
  quotedKeys: true,
};

const PAYLOAD_KEYS = ["result", "error", "data", "payload", "event"] as const;
const PAYLOAD_KEYS_WITH_CAUSE = [...PAYLOAD_KEYS, "cause"] as const;
const IDLE_FAILED_QUOTED = /["']?idle_outcome["']?\s*[:=]\s*["']?failed/i;
const IDLE_FAILED_UNQUOTED = /idle_outcome\s*[:=]\s*["']?failed/i;
const EMPTY_CONTENT = /["']?content["']?\s*[:=]\s*\[\s*\]/i;

function isSerializedIdleFailure(value: string, semantics: IdleFailureSemantics): boolean {
  const idleFailed = semantics.quotedKeys ? IDLE_FAILED_QUOTED : IDLE_FAILED_UNQUOTED;
  return idleFailed.test(value) && EMPTY_CONTENT.test(value);
}

function idleFailureRecord(record: Record<string, unknown>, semantics: IdleFailureSemantics): boolean {
  const idle = record.idle_outcome ?? record.idleOutcome;
  const marked = record.type === "idle_outcome" || record.kind === "idle_outcome";
  return (
    idle === "failed" ||
    (marked && record.outcome === "failed") ||
    (semantics.acceptBareOutcome && record.outcome === "failed")
  );
}

function childPayloads(record: Record<string, unknown>, semantics: IdleFailureSemantics): unknown[] {
  const keys = semantics.followCause ? PAYLOAD_KEYS_WITH_CAUSE : PAYLOAD_KEYS;
  const payloads: unknown[] = [];
  for (const key of keys) if (key in record) payloads.push(record[key]);
  return payloads;
}

function isIdleFailedEmptyRecord(record: Record<string, unknown>, semantics: IdleFailureSemantics): boolean {
  return idleFailureRecord(record, semantics) && hasEmptyContent(record);
}

function matchesIdleFailure(
  value: unknown,
  semantics: IdleFailureSemantics,
  depth: number,
  seen: Set<unknown>,
): boolean {
  if (depth > 4) return false;
  if (typeof value === "string") return isSerializedIdleFailure(value, semantics);
  if (!isRecord(value)) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (isIdleFailedEmptyRecord(value, semantics)) return true;
  return childPayloads(value, semantics).some((payload) =>
    matchesIdleFailure(payload, semantics, depth + 1, seen),
  );
}

/**
 * Detects an idle failure carrying an empty result (the empty-dispatch
 * contract violation), structured or serialized.
 *
 * Defaults to the failure-class semantics; callers with stricter historical
 * semantics pass their own {@link IdleFailureSemantics}.
 */
export function isIdleFailedEmptyResult(
  value: unknown,
  semantics: IdleFailureSemantics = FAILURE_CLASS_SEMANTICS,
): boolean {
  return matchesIdleFailure(value, semantics, 0, new Set());
}

function collectText(value: unknown, depth = 0, seen = new Set<unknown>()): string {
  if (depth > 4 || value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Error) {
    if (seen.has(value)) return "";
    seen.add(value);
    const record = value as unknown as Record<string, unknown>;
    return [
      value.name,
      value.message,
      record.code,
      record.cause === undefined ? "" : collectText(record.cause, depth + 1, seen),
      value.stack ?? "",
    ].join(" ");
  }
  if (typeof value !== "object") return "";
  if (seen.has(value)) return "";
  seen.add(value);
  return Object.entries(value as Record<string, unknown>)
    .map(([key, entry]) => `${key}:${collectText(entry, depth + 1, seen)}`)
    .join(" ");
}

const CONTRACT_PATTERNS: readonly RegExp[] = [
  /prompt[_\s-]?mismatch/i,
  /\bcontract[_\s-]?violation\b/i,
  /\bcontract[_\s-]?error\b/i,
];

const ENVIRONMENT_PATTERNS: readonly RegExp[] = [
  /\b(?:http\s*)?(?:401|403)\b/i,
  /\b(?:artifactory)\b[^\n]{0,120}\b(?:401|403|unauthorized|forbidden|denied|auth|credential|token)\b/i,
  /\b(?:unauthorized|forbidden)\b[^\n]{0,120}\bartifactory\b/i,
  /\bartifactory\b/i,
  /(?:jdk|java)[\s:_-]*21\b/i,
  /invalid target release:?\s*21\b/i,
  /release (?:version )?21 not supported/i,
  /(?:profil|profile)[_\s-]*maven/i,
  /maven[_\s-]*(?:profil|profile)/i,
  /\bmcp\b[^\n]{0,120}\b(?:down|unavailable|disconnected|offline|not\s+(?:running|connected|available|reachable)|unreachable|connection\s+refused|econnrefused|failed\s+to\s+(?:start|connect)|stopped)\b/i,
  /\b(?:down|unavailable|disconnected|offline|unreachable)\b[^\n]{0,120}\bmcp\b/i,
  /\bendpoint\b[^\n]{0,80}\b(?:retir[ée]e?|retired|removed|withdrawn|decommissioned|gone|no longer\s+(?:available|supported|exists))/i,
  /\b(?:environment_blocked|env_prerequisite_failed)\b/i,
];

const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /\b429\b/,
  /\btoo many requests\b/i,
  /\brate[_\s-]?limit(?:ed|ing)?\b/i,
  /provider\.go-active/i,
  /\bgo-active\b/i,
  /provider\.no-route/i,
  /\bno-route\b/i,
  /\bcellbusyerror\b/i,
  /\bcell_busy\b/i,
  /sqlite_busy/i,
  /\bdatabase is locked\b/i,
  /\b(?:econnreset|econnrefused|etimedout|enotfound|eai_again|epipe|ehostunreach|enetunreach)\b/i,
  /\bsocket hang up\b/i,
  /\bnetwork\b/i,
  /\bfetch failed\b/i,
  /\btimed?\s*out\b/i,
  /\btimeout\b/i,
  /\b(?:502|503|504)\b/,
];

function matchesAny(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * Classifies an error or event payload into the frozen failure taxonomy.
 *
 * Accepts `Error` instances, strings, or structured events/objects (including
 * nested `result`/`error`/`payload` fields).
 *
 * @param input - the thrown error or the dispatch/idle event object.
 * @returns the failure class, in strict precedence order.
 */
export function classifyFailure(input: unknown): FailureClass {
  const text = collectText(input);
  if (matchesAny(CONTRACT_PATTERNS, text)) return "contract";
  if (matchesAny(ENVIRONMENT_PATTERNS, text)) return "environment_blocked";
  if (matchesAny(TRANSIENT_PATTERNS, text)) return "transient";
  // An idle failure with empty content is a transient empty result (retry once),
  // unless the payload text marks it contract/environment_blocked above.
  if (isIdleFailedEmptyResult(input)) return "transient";
  return "terminal";
}
