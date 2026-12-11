/**
 * Auto-capture hook: store important assistant output after an agent turn.
 */
import { swarmMemory } from "../cli.js";
import type { SwarmPluginConfig } from "../config.js";
import { detectTags, isDuplicate, isEntityRich, isSystemMessage, markAsStored, shouldCapture } from "./patterns.js";

/**
 * Collect assistant-authored text blocks, skipping system chatter.
 */
function collectAssistantTexts(messages: unknown[]): string[] {
  const texts: string[] = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const msgObj = msg as Record<string, unknown>;
    // Only capture assistant responses — user messages and system are noise
    if (msgObj.role !== "assistant") continue;

    const content = msgObj.content;
    if (typeof content === "string") {
      if (!isSystemMessage(content)) texts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const blockObj = block as Record<string, unknown>;
      if (blockObj.type === "text" && typeof blockObj.text === "string") {
        if (!isSystemMessage(blockObj.text)) texts.push(blockObj.text);
      }
    }
  }
  return texts;
}

/**
 * Store one captured memory.
 */
function storeMemory(cfg: SwarmPluginConfig, text: string, contentLimit: number): "stored" | "duplicate" | "failed" {
  const truncated = text.slice(0, contentLimit);

  // Check for duplicates before storing
  if (isDuplicate(truncated, cfg.dedupScore)) {
    if (cfg.debug) console.log(`[swarm-plugin] Skipping duplicate: ${truncated.slice(0, 50)}...`);
    return "duplicate";
  }

  const tags = detectTags(text);
  const storeParams: Record<string, unknown> = { information: truncated, tags: tags.join(",") };

  // Enable entity extraction for entity-rich content
  if (cfg.extractEntitiesOnCapture && isEntityRich(text)) {
    storeParams.extractEntities = true;
  }

  const result = swarmMemory("store", storeParams);
  if (!result.success) return "failed";

  markAsStored(truncated);
  return "stored";
}

export function createCaptureHandler(
  cfg: SwarmPluginConfig,
): (event: Record<string, unknown>) => void {
  return (event: Record<string, unknown>) => {
    if (!event.success || !Array.isArray(event.messages) || event.messages.length === 0) return;

    try {
      const texts = collectAssistantTexts(event.messages);
      const toCapture = texts.filter((t) => shouldCapture(t) && !t.includes("<hivemind-context>"));
      if (toCapture.length === 0) return;

      const maxCaptures = cfg.maxCapturePerTurn || 1;
      const contentLimit = cfg.captureContentLimit || 1000;
      let stored = 0;
      let skippedDupes = 0;

      for (const text of toCapture.slice(0, maxCaptures)) {
        const outcome = storeMemory(cfg, text, contentLimit);
        if (outcome === "stored") stored++;
        if (outcome === "duplicate") skippedDupes++;
      }

      if (cfg.debug && (stored > 0 || skippedDupes > 0)) {
        console.log(`[swarm-plugin] Captured ${stored} memories, skipped ${skippedDupes} duplicates`);
      }
    } catch (err) {
      if (cfg.debug) console.log(`[swarm-plugin] Capture error: ${err}`);
    }
  };
}
