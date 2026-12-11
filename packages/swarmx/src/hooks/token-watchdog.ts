/**
 * Context-pressure watchdog hook: appends at most one advisory system part per
 * threshold. Non-fatal by construction.
 */
import { logSwallowed } from "../log";

/** Structural view of the host request event the hook mutates. */
export interface TokenPressureEventLike {
  sessionID: string;
  system: Array<{ type: "text"; text: string }>;
}

export interface TokenWatchdogLike {
  evaluate(sessionID: string, inputTokens: number): { text: string } | undefined;
}

/** Minimal session view the watchdog reads. */
export interface TokenWatchdogSession {
  readonly parentID?: string | null;
  readonly tokens?: { readonly input?: number };
}

export async function pushTokenPressureNotice(
  event: TokenPressureEventLike,
  getSession: (args: { sessionID: string }) => Promise<TokenWatchdogSession>,
  watchdog: TokenWatchdogLike,
): Promise<void> {
  try {
    const session = await getSession({ sessionID: event.sessionID });
    // Worker (child) sessions have a parent; only the root coordinator is
    // monitored. `null` is treated as a verified root.
    if (session.parentID !== undefined && session.parentID !== null) return;
    const inputTokens = session.tokens?.input;
    if (typeof inputTokens !== "number") return;
    const notice = watchdog.evaluate(event.sessionID, inputTokens);
    if (notice === undefined) return;
    event.system.push({ type: "text", text: notice.text });
  } catch (error) {
    // A watchdog must never fail the host request.
    logSwallowed("swarmx:token-watchdog", error);
  }
}
