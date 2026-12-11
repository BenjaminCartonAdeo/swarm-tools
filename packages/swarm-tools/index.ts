/**
 * Clawdbot Swarm Plugin
 *
 * Integrates swarm-tools into clawdbot:
 * - Hive: cell/task management
 * - Hivemind: semantic memory
 * - Swarmmail: agent coordination
 * - Swarm: parallel workflow orchestration
 *
 * This file is the server entry point only: tool definitions live in
 * `src/tools/`, memory hooks in `src/hivemind/`, and CLI access in `src/cli.ts`.
 */
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { setGlobalProjectKey } from "./src/cli.js";
import { resolveConfig } from "./src/config.js";
import { createCaptureHandler } from "./src/hivemind/capture.js";
import { createRecallHandler } from "./src/hivemind/recall.js";
import { registerSwarmTools } from "./src/tools/register.js";

// Canonical tool definitions, shared with the MCP server (bin/mcp-server.ts)
export { SWARM_TOOLS } from "./src/tools/index.js";

// ============================================================================
// Plugin Export
// ============================================================================

const swarmPlugin = {
  id: "swarm-tools",
  name: "Swarm Tools",
  description: "Multi-agent swarm coordination with hivemind memory (auto-recall/capture), cells, and workflows",
  configSchema: {
    type: "object",
    properties: {
      autoRecall: { type: "boolean", default: true, description: "Inject relevant memories before each turn" },
      autoCapture: { type: "boolean", default: true, description: "Store important info after each turn" },
      maxRecallResults: { type: "number", default: 3, description: "Max memories to inject" },
      minScore: { type: "number", default: 0.55, description: "Min similarity score for recall" },
      dedupScore: { type: "number", default: 0.85, description: "Min similarity to consider duplicate (prevents storing)" },
      memoryScope: { type: "string", default: "global", description: "Memory scope: 'global' (system-wide) or 'project' (per-directory)" },
      globalMemoryPath: { type: "string", description: "Path for global memory (default: ~/clawd)" },
      decayTierFilter: { type: "string", default: "hot", description: "Filter memories by decay tier: hot, warm, cold, stale, or 'all'" },
      extractEntitiesOnCapture: { type: "boolean", default: true, description: "Extract entities from captured memories" },
      recallCooldownMs: { type: "number", default: 30000, description: "Min ms between recall queries (prevents flooding)" },
      maxCapturePerTurn: { type: "number", default: 1, description: "Max memories to capture per agent turn" },
      captureContentLimit: { type: "number", default: 1000, description: "Max chars to store per captured memory" },
      recallContentLimit: { type: "number", default: 600, description: "Max chars to show per recalled memory" },
      debug: { type: "boolean", default: false, description: "Debug logging" },
    },
    additionalProperties: false,
  },

  register(api: OpenClawPluginApi) {
    const cfg = resolveConfig(api.pluginConfig);

    // Set global project key for system-wide memory
    if (cfg.memoryScope === "global") {
      setGlobalProjectKey(cfg.globalMemoryPath);
      console.log(`[swarm-plugin] Using global memory scope: ${cfg.globalMemoryPath}`);
    }

    // Register all swarm tools
    const toolCount = registerSwarmTools(api);
    console.log(`[swarm-plugin] Registered ${toolCount} tools`);

    // ========================================================================
    // Auto-recall: inject relevant memories before agent starts
    // ========================================================================
    if (cfg.autoRecall) {
      if (cfg.debug) console.log(`[swarm-plugin] Registering before_agent_start hook`);
      api.on("before_agent_start", createRecallHandler(cfg));
    }

    // ========================================================================
    // Auto-capture: store important info after agent ends
    // ========================================================================
    if (cfg.autoCapture) {
      api.on("agent_end", createCaptureHandler(cfg));
    }

    if (cfg.autoRecall || cfg.autoCapture) {
      console.log(`[swarm-plugin] Hivemind hooks: autoRecall=${cfg.autoRecall}, autoCapture=${cfg.autoCapture}`);
    }
  },
};

export default swarmPlugin;
