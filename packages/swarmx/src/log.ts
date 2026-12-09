/**
 * Swallowed-error logging.
 *
 * Background work (the startup drain) must never crash setup, but a silent catch
 * hides the stuck effect. One JSON line on stderr keeps it observable and machine
 * readable without adding a logging dependency.
 */
export function logSwallowed(scope: string, error: unknown, data: Record<string, unknown> = {}): void {
  const name = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message : String(error);
  const line = JSON.stringify({
    level: "warn",
    scope,
    name,
    message,
    ...data,
    at: new Date().toISOString(),
  });
  process.stderr.write(`${line}\n`);
}
