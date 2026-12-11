const SENSITIVE_ASSIGNMENT =
  /(["']?)([A-Za-z0-9_.-]*(?:token|key|secret|password|authorization|bearer)[A-Za-z0-9_.-]*)\1(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi;
const BEARER_VALUE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SK_TOKEN = /\bsk-[A-Za-z0-9_-]{6,}/g;
const GHP_TOKEN = /\bghp_[A-Za-z0-9]{6,}/g;

/**
 * Masks secret-looking values in a diagnostic string.
 *
 * Handles `key=value` / `key: value` forms for sensitive key names, `Bearer`
 * schemes and common provider token prefixes. Applied to every error message
 * and stderr excerpt; never applied to a successful payload.
 *
 * @param text - raw diagnostic text.
 * @returns the text with secret values replaced by `[REDACTED]`.
 */
export function redact(text: string): string {
  return text
    .replace(BEARER_VALUE, "Bearer [REDACTED]")
    .replace(SENSITIVE_ASSIGNMENT, (_match: string, quote: string, key: string, separator: string) => {
      return `${quote}${key}${quote}${separator}[REDACTED]`;
    })
    .replace(SK_TOKEN, "[REDACTED]")
    .replace(GHP_TOKEN, "[REDACTED]");
}
