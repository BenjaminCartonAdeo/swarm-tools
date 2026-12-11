/**
 * Agent Mail tools — session lifecycle
 *
 * Init (ensure project + register agent), health probing, and manual restart.
 */
import { tool } from "@opencode-ai/plugin";
import { warnMissingTool } from "../tool-availability.js";
import {
  AGENT_MAIL_URL,
  DEFAULT_OPENCODE_MODEL,
  getAgentMailProjectDirectory,
} from "./config.js";
import { checkAgentMailAvailable, mcpCall, resetAgentMailCache } from "./client.js";
import {
  isServerFunctional,
  resetConsecutiveFailures,
  restartServer,
} from "./recovery.js";
import { setState } from "./session.js";
import type { AgentInfo, AgentMailState, ProjectInfo } from "./types.js";

/**
 * Initialize Agent Mail session
 */
export const agentmail_init = tool({
  description:
    "Initialize Agent Mail session (ensure project + register agent)",
  args: {
    project_path: tool.schema
      .string()
      .optional()
      .describe(
        "Absolute path to the project/repo (defaults to current working directory)",
      ),
    agent_name: tool.schema
      .string()
      .optional()
      .describe("Agent name (omit for auto-generated adjective+noun)"),
    task_description: tool.schema
      .string()
      .optional()
      .describe("Description of current task"),
  },
  async execute(args, ctx) {
    // Use provided path or fall back to configured project directory
    // This prevents using the plugin's directory when working in a different project
    const projectPath = args.project_path || getAgentMailProjectDirectory();

    // Check if Agent Mail is available
    const available = await checkAgentMailAvailable();
    if (!available) {
      warnMissingTool("agent-mail");
      return JSON.stringify(
        {
          error: "Agent Mail server not available",
          available: false,
          hint: "Start Agent Mail with: agent-mail serve",
          fallback:
            "Swarm will continue without multi-agent coordination. File conflicts possible if multiple agents active.",
        },
        null,
        2,
      );
    }

    // Retry loop with restart on failure
    const MAX_INIT_RETRIES = 3;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= MAX_INIT_RETRIES; attempt++) {
      try {
        // 1. Ensure project exists
        const project = await mcpCall<ProjectInfo>("ensure_project", {
          human_key: projectPath,
        });

        // 2. Register agent
        const agent = await mcpCall<AgentInfo>("register_agent", {
          project_key: projectPath,
          program: "opencode",
          model: DEFAULT_OPENCODE_MODEL,
          name: args.agent_name, // undefined = auto-generate
          task_description: args.task_description || "",
        });

        // 3. Store state using sessionID
        const state: AgentMailState = {
          projectKey: projectPath,
          agentName: agent.name,
          reservations: [],
          startedAt: new Date().toISOString(),
        };
        setState(ctx.sessionID, state);

        // Success - if we retried, log it
        if (attempt > 1) {
          console.warn(
            `[agent-mail] Init succeeded on attempt ${attempt} after restart`,
          );
        }

        return JSON.stringify({ project, agent, available: true }, null, 2);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        const isUnexpectedError = lastError.message
          .toLowerCase()
          .includes("unexpected error");

        console.warn(
          `[agent-mail] Init attempt ${attempt}/${MAX_INIT_RETRIES} failed: ${lastError.message}`,
        );

        // If it's an "unexpected error" and we have retries left, restart and retry
        if (isUnexpectedError && attempt < MAX_INIT_RETRIES) {
          console.warn(
            "[agent-mail] Detected 'unexpected error', restarting server...",
          );
          const restarted = await restartServer();
          if (restarted) {
            // Clear cache and retry
            resetAgentMailCache();
            resetConsecutiveFailures();
            // Small delay to let server stabilize
            await new Promise((resolve) => setTimeout(resolve, 1000));
            continue;
          }
        }

        // For non-unexpected errors or if restart failed, don't retry
        if (!isUnexpectedError) {
          break;
        }
      }
    }

    // All retries exhausted
    return JSON.stringify(
      {
        error: `Agent Mail init failed after ${MAX_INIT_RETRIES} attempts`,
        available: false,
        lastError: lastError?.message,
        hint: "Manually restart Agent Mail: pkill -f agent-mail && agent-mail serve",
        fallback: "Swarm will continue without multi-agent coordination.",
      },
      null,
      2,
    );
  },
});

/**
 * Check Agent Mail health
 */
export const agentmail_health = tool({
  description: "Check if Agent Mail server is running",
  args: {},
  async execute() {
    try {
      const response = await fetch(`${AGENT_MAIL_URL}/health/liveness`);
      if (response.ok) {
        // Also check if MCP is functional
        const functional = await isServerFunctional();
        if (functional) {
          return "Agent Mail is running and functional";
        }
        return "Agent Mail health OK but MCP not responding - consider restart";
      }
      return `Agent Mail returned status ${response.status}`;
    } catch (error) {
      return `Agent Mail not reachable: ${error instanceof Error ? error.message : String(error)}`;
    }
  },
});

/**
 * Manually restart Agent Mail server
 *
 * Use when server is in bad state (health OK but MCP failing).
 * This kills the existing process and starts a fresh one.
 */
export const agentmail_restart = tool({
  description:
    "Manually restart Agent Mail server (use when getting 'unexpected error')",
  args: {
    force: tool.schema
      .boolean()
      .optional()
      .describe(
        "Force restart even if server appears healthy (default: false)",
      ),
  },
  async execute(args) {
    // Check if restart is needed
    if (!args.force) {
      const functional = await isServerFunctional();
      if (functional) {
        return JSON.stringify(
          {
            restarted: false,
            reason: "Server is functional, no restart needed",
            hint: "Use force=true to restart anyway",
          },
          null,
          2,
        );
      }
    }

    // Attempt restart
    console.warn("[agent-mail] Manual restart requested...");
    const success = await restartServer();

    // Clear caches
    resetAgentMailCache();
    resetConsecutiveFailures();

    if (success) {
      return JSON.stringify(
        {
          restarted: true,
          success: true,
          message: "Agent Mail server restarted successfully",
        },
        null,
        2,
      );
    }

    return JSON.stringify(
      {
        restarted: true,
        success: false,
        error: "Restart attempted but server did not come back up",
        hint: "Check server logs or manually start: agent-mail serve",
      },
      null,
      2,
    );
  },
});
