/**
 * Auto-recall hook: inject relevant memories before an agent turn.
 */
import { swarmMemory } from "../cli.js";
import type { MemoryResult } from "../cli.js";
import type { SwarmPluginConfig } from "../config.js";
import { formatRecallContext, isSystemMessage } from "./patterns.js";

export interface RecallResult {
  prependContext: string;
}

export function createRecallHandler(
  cfg: SwarmPluginConfig,
): (event: Record<string, unknown>) => RecallResult | undefined {
  let lastRecallTime = 0;

  return (event: Record<string, unknown>) => {
    const prompt = event.prompt as string | undefined;
    if (!prompt || prompt.length < 30) {
      if (cfg.debug) console.log(`[swarm-plugin] Skipping recall: prompt too short`);
      return;
    }

    // Gate: skip system messages
    if (isSystemMessage(prompt)) {
      if (cfg.debug) console.log(`[swarm-plugin] Skipping recall: system message`);
      return;
    }

    // Gate: cooldown between recall queries
    const now = Date.now();
    const cooldown = cfg.recallCooldownMs || 30000;
    if (now - lastRecallTime < cooldown) {
      if (cfg.debug) console.log(`[swarm-plugin] Skipping recall: cooldown (${Math.round((cooldown - (now - lastRecallTime)) / 1000)}s remaining)`);
      return;
    }
    lastRecallTime = now;

    try {
      // Truncate query to first 200 chars — full prompts are noisy
      const queryText = prompt.slice(0, 200);
      if (cfg.debug) console.log(`[swarm-plugin] Querying hivemind for: ${queryText.slice(0, 50)}...`);
      const findParams: Record<string, unknown> = { query: queryText, limit: cfg.maxRecallResults };
      if (cfg.decayTierFilter && cfg.decayTierFilter !== "all") {
        findParams.decayTier = cfg.decayTierFilter;
      }
      const result = swarmMemory("find", findParams);
      if (cfg.debug) console.log(`[swarm-plugin] Hivemind result: success=${result.success}`);
      if (!result.success) return;

      // swarm memory find returns { success, results } not { success, data: { results } }
      const parsed = result as unknown as { success: boolean; results?: MemoryResult[] };
      const results = (parsed.results || []).filter((r) => r.score >= cfg.minScore);
      if (cfg.debug) console.log(`[swarm-plugin] Found ${results.length} memories above ${cfg.minScore} threshold`);
      if (results.length === 0) return;

      const context = formatRecallContext(results, cfg.recallContentLimit);
      if (cfg.debug) console.log(`[swarm-plugin] Injecting ${results.length} memories (${context.length} chars)`);

      return { prependContext: context };
    } catch (err) {
      if (cfg.debug) console.log(`[swarm-plugin] Recall error: ${err}`);
      return;
    }
  };
}
