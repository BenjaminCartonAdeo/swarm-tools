/**
 * Heuristics deciding which text is worth capturing into hivemind memory.
 *
 * Kept free of I/O so the filters are trivially testable.
 */
import { swarmMemory } from "../cli.js";
import type { MemoryResult } from "../cli.js";

export const ACTIVE_MEMORY_HASH_LIMIT = 100;
const HASH_PRUNE_COUNT = 20;

export function hashContent(text: string): string {
  // Simple hash for dedup - first 100 chars normalized + length
  const normalized = text.slice(0, 100).toLowerCase().replace(/\s+/g, " ").trim();
  return `${normalized.length}:${normalized.slice(0, 50)}`;
}

// Content hash cache to prevent duplicates within session
const recentContentHashes = new Set<string>();

/**
 * Check if content is a duplicate (in session cache or similar in DB)
 */
export function isDuplicate(text: string, minScore = 0.85): boolean {
  const hash = hashContent(text);

  // Check session cache first (fast)
  if (recentContentHashes.has(hash)) {
    return true;
  }

  // Check DB for similar content (semantic dedup)
  const result = swarmMemory("find", { query: text.slice(0, 200), limit: 3 });
  if (result.success && result.results) {
    for (const r of result.results) {
      if (r.score >= minScore) {
        // Very similar content exists
        return true;
      }
    }
  }

  return false;
}

/**
 * Add content hash to session cache
 */
export function markAsStored(text: string): void {
  recentContentHashes.add(hashContent(text));

  // Prune cache if too large
  if (recentContentHashes.size > ACTIVE_MEMORY_HASH_LIMIT) {
    Array.from(recentContentHashes).slice(0, HASH_PRUNE_COUNT).forEach((h) => recentContentHashes.delete(h));
  }
}

// Patterns that indicate content worth storing (must signal actual knowledge, not system logs)
const STRONG_CAPTURE_PATTERNS = [
  /\b(prefer|always use|never use|convention is|standard is)\b/i,
  /\b(decided to|chose .+ because|decision:|the approach is)\b/i,
  /\b(learned that|discovered that|found out that|realized that|turns out|gotcha:|pitfall:)\b/i,
  /\b(pattern:|architecture:|design decision)\b/i,
  /\b(important:|warning:|caveat:|careful with|watch out for)\b/i,
  /\b(requires|must be|needs to be|config.+should)\b/i,
];

// Patterns that indicate entity-rich content (names, projects, technologies)
const ENTITY_PATTERNS = [
  /\b([A-Z][a-z]+ [A-Z][a-z]+)\b/, // Proper names (e.g., "John Smith")
  /\b(React|Next\.js|TypeScript|JavaScript|Python|Java|AWS|Azure|GCP)\b/i, // Technologies
  /\b(GitHub|GitLab|Jira|Slack|Notion|Figma)\b/i, // Tools/platforms
  /\b(project|repository|repo|codebase|app|application|system)\s+['""]?([A-Z][a-z-]+)/i, // Named projects
  /\b([A-Z][A-Z0-9_-]{2,})\b/, // Acronyms/constants (e.g., "API", "DB_HOST")
];

const SKIP_PATTERNS = [
  /^(ok|okay|sure|yes|no|thanks|thank you|got it|understood)\.?$/i,
  /^(hi|hello|hey|bye|goodbye)\.?$/i,
  /<hivemind-context>[\s\S]*<\/hivemind-context>/,
  /^\s*$/,
];

const SYSTEM_MESSAGE_PATTERNS = [
  /^System:\s*\[/,                    // System: [timestamp] messages
  /^OUTCOME:/,                        // Swarm OUTCOME blocks
  /^DECISION:/,                       // Swarm DECISION blocks
  /^COMPACTION:/,                     // Context compaction markers
  /health.?watchdog/i,                // Health watchdog checks
  /^Exec completed/i,                 // Exec completion logs
  /heartbeat/i,                       // Heartbeat prompts
  /^Run ~?\/?.*health-watchdog/i,     // Health watchdog commands
  /^\[.*\]\s*(Starting|Checking|Running)/, // Bracketed system logs
  /^Telegram\b/i,                     // Telegram relay messages
  /^Session \w+ \(\d{4}-/,           // Auto session summaries
  /^Session ended without summary/,   // Garbage summary placeholder
  /openclaw system event/i,           // Event notifications
  /^\[swarm-plugin\]/,                // Plugin's own log output
  /^<hivemind-context>/,              // Previously injected context
  /Read HEARTBEAT\.md/i,              // Heartbeat instructions
  /HEARTBEAT_OK/i,                    // Heartbeat responses
  /^Worker Monitor/i,                 // Worker monitor logs
  /Ralph loop monitor/i,              // Ralph loop checks
];

export function isSystemMessage(text: string): boolean {
  const trimmed = text.trim();
  return SYSTEM_MESSAGE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isEntityRich(text: string): boolean {
  const matches = ENTITY_PATTERNS.filter((pattern) => pattern.test(text)).length;
  return matches >= 2; // At least 2 entity patterns
}

export function shouldCapture(text: string): boolean {
  if (text.length < 80) return false;
  if (SKIP_PATTERNS.some((pattern) => pattern.test(text))) return false;
  // Block system messages — this is the primary noise filter
  if (isSystemMessage(text)) return false;

  // Require a strong capture signal
  if (STRONG_CAPTURE_PATTERNS.some((pattern) => pattern.test(text))) return true;

  // Only capture long messages if they're also entity-rich (not just verbose system output)
  return text.length > 300 && isEntityRich(text);
}

export function detectTags(text: string): string[] {
  const tags: string[] = ["auto-captured"];
  const lower = text.toLowerCase();
  if (/\b(prefer|always use|never use|convention)\b/.test(lower)) tags.push("preference");
  if (/\b(decision|decided|chose|approach)\b/.test(lower)) tags.push("decision");
  if (/\b(learned|discovered|found out|realized|turns out|gotcha|pitfall)\b/.test(lower)) tags.push("learning");
  if (/\b(gotcha|pitfall|caveat|watch out|careful with|warning)\b/.test(lower)) tags.push("gotcha");
  if (/\b(architecture|pattern|design decision|system design)\b/.test(lower)) tags.push("architecture");
  if (/\b(config|configuration|setting|env|environment)\b/.test(lower)) tags.push("config");
  return tags;
}

export function formatRecallContext(results: MemoryResult[], contentLimit = 600): string {
  if (results.length === 0) return "";
  const lines = results.map((r) => {
    const tags = r.memory.metadata?.tags?.join(",") || "general";
    const score = Math.round(r.score * 100);
    const content = r.memory.content.slice(0, contentLimit);
    return `- (${score}%) [${tags}] ${content}${content.length >= contentLimit ? "..." : ""}`;
  });
  return `<hivemind-context>\n${lines.join("\n")}\n</hivemind-context>`;
}
