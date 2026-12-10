/**
 * Agent Mail — server recovery
 *
 * Health probes, process restart, and the consecutive-failure counter that
 * both the restart policy and the retry loop share.
 */
import { AGENT_MAIL_URL, RECOVERY_CONFIG } from "./config.js";

/** Track consecutive failures for recovery decisions */
let consecutiveFailures = 0;
let lastRestartAttempt = 0;
let isRestarting = false;

/** Current consecutive failure count (for retry decisions/logging). */
export function getConsecutiveFailures(): number {
  return consecutiveFailures;
}

/** Record one more failed call and return the new count. */
export function bumpConsecutiveFailures(): number {
  consecutiveFailures++;
  return consecutiveFailures;
}

/** Clear the consecutive failure counter. */
export function resetConsecutiveFailures(): void {
  consecutiveFailures = 0;
}

/**
 * Check if the server is responding to health checks
 */
export async function isServerHealthy(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);

    const response = await fetch(`${AGENT_MAIL_URL}/health/liveness`, {
      signal: controller.signal,
    });
    clearTimeout(timeout);

    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Test if the server can handle a basic MCP call
 * This catches cases where health is OK but MCP is broken
 */
export async function isServerFunctional(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    const response = await fetch(`${AGENT_MAIL_URL}/mcp/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "health-test",
        method: "tools/call",
        params: { name: "health_check", arguments: {} },
      }),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!response.ok) return false;

    const json = (await response.json()) as { result?: { isError?: boolean } };
    // Check if it's an error response
    if (json.result?.isError) return false;

    return true;
  } catch {
    return false;
  }
}

/**
 * Attempt to restart the Agent Mail server
 *
 * Finds the running process, kills it, and starts a new one.
 * Returns true if restart was successful.
 */
export async function restartServer(): Promise<boolean> {
  if (!RECOVERY_CONFIG.enabled) {
    console.warn(
      "[agent-mail] Auto-restart disabled via OPENCODE_AGENT_MAIL_AUTO_RESTART=false",
    );
    return false;
  }

  // Prevent concurrent restart attempts
  if (isRestarting) {
    console.warn("[agent-mail] Restart already in progress");
    return false;
  }

  // Respect cooldown
  const now = Date.now();
  if (now - lastRestartAttempt < RECOVERY_CONFIG.restartCooldownMs) {
    const waitSec = Math.ceil(
      (RECOVERY_CONFIG.restartCooldownMs - (now - lastRestartAttempt)) / 1000,
    );
    console.warn(`[agent-mail] Restart cooldown active, wait ${waitSec}s`);
    return false;
  }

  isRestarting = true;
  lastRestartAttempt = now;

  try {
    console.warn("[agent-mail] Attempting server restart...");

    // Find the agent-mail process
    const findProc = Bun.spawn(["lsof", "-i", ":8765", "-t"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const findOutput = await new Response(findProc.stdout).text();
    await findProc.exited;

    const pids = findOutput.trim().split("\n").filter(Boolean);

    if (pids.length > 0) {
      // Kill existing process(es)
      for (const pid of pids) {
        console.warn(`[agent-mail] Killing process ${pid}`);
        Bun.spawn(["kill", pid]);
      }

      // Wait for process to die
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    // Find the agent-mail installation directory
    // Try common locations
    const possiblePaths = [
      `${process.env.HOME}/Code/Dicklesworthstone/mcp_agent_mail`,
      `${process.env.HOME}/.local/share/agent-mail`,
      `${process.env.HOME}/mcp_agent_mail`,
    ];

    let serverDir: string | null = null;
    for (const path of possiblePaths) {
      try {
        const stat = await Bun.file(`${path}/pyproject.toml`).exists();
        if (stat) {
          serverDir = path;
          break;
        }
      } catch {
        continue;
      }
    }

    if (!serverDir) {
      console.error(
        "[agent-mail] Could not find agent-mail installation directory",
      );
      return false;
    }

    // Start the server
    console.warn(`[agent-mail] Starting server from ${serverDir}`);
    Bun.spawn(["python", "-m", "mcp_agent_mail.cli", "serve-http"], {
      cwd: serverDir,
      stdout: "ignore",
      stderr: "ignore",
      // Detach so it survives our process
      detached: true,
    });

    // Wait for server to come up
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (await isServerHealthy()) {
        console.warn("[agent-mail] Server restarted successfully");
        consecutiveFailures = 0;
        return true;
      }
    }

    console.error("[agent-mail] Server failed to start after restart");
    return false;
  } catch (error) {
    console.error("[agent-mail] Restart failed:", error);
    return false;
  } finally {
    isRestarting = false;
  }
}

/**
 * Reset recovery state (for testing)
 */
export function resetRecoveryState(): void {
  consecutiveFailures = 0;
  lastRestartAttempt = 0;
  isRestarting = false;
}
