const SENSITIVE_ASSIGNMENT =
  /(["']?)([A-Za-z0-9_.-]*(?:token|key|secret|password|passwd|pwd|credential|authorization|bearer|artifactory|jfrog)[A-Za-z0-9_.-]*)\1(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi;
const BEARER_VALUE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SK_TOKEN = /\bsk-[A-Za-z0-9_-]{6,}/g;
const GHP_TOKEN = /\bghp_[A-Za-z0-9]{6,}/g;
/** Artifactory API keys (`AKCp…`) and JFrog access tokens (`eyJ…` is left alone: too broad). */
const ARTIFACTORY_KEY = /\bAKCp[A-Za-z0-9]{10,}\b/g;
/** Credentials embedded in a URL (`https://user:secret@host`). */
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;

/**
 * Masks secret-looking values in a diagnostic string.
 *
 * Handles `key=value` / `key: value` forms for sensitive key names, `Bearer`
 * schemes, credentials embedded in URLs, Artifactory API keys and common
 * provider token prefixes. Applied to every error message, probe output and
 * event payload; never applied to a successful uncorrelated payload.
 *
 * @param text - raw diagnostic text.
 * @returns the text with secret values replaced by `[REDACTED]`.
 */
export function redact(text: string): string {
  return text
    .replace(URL_CREDENTIALS, "$1$2:[REDACTED]@")
    .replace(BEARER_VALUE, "Bearer [REDACTED]")
    .replace(SENSITIVE_ASSIGNMENT, (_match: string, quote: string, key: string, separator: string) => {
      return `${quote}${key}${quote}${separator}[REDACTED]`;
    })
    .replace(ARTIFACTORY_KEY, "[REDACTED]")
    .replace(SK_TOKEN, "[REDACTED]")
    .replace(GHP_TOKEN, "[REDACTED]");
}
