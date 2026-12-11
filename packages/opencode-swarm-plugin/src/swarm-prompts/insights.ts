/**
 * Swarm Prompts — prompt insights injection
 *
 * Queries eval failures and swarm insights, formats them for prompt injection.
 */
import { getMemoryAdapter } from "../memory-tools.js";
// ============================================================================
// Eval Failure Learning Integration
// ============================================================================

/**
 * Query recent eval failures from semantic memory
 * 
 * Coordinators call this at session start to learn from recent eval regressions.
 * Returns formatted string for injection into coordinator prompts.
 * 
 * @returns Formatted string of recent failures (empty if none or memory unavailable)
 */
export async function getRecentEvalFailures(): Promise<string> {
  try {
    const adapter = await getMemoryAdapter();
    
    // Query memories for eval failures
    const result = await adapter.find({
      query: "eval-failure regression coordinator",
      limit: 3,
    });
    
    if (result.count === 0) {
      return "";
    }
    
    const lines = result.results.map((f) => `- ${f.content.slice(0, 200)}...`);
    
    return `
## ⚠️ Recent Eval Failures (Learn From These)

The following eval regressions were detected recently. Avoid these patterns:

${lines.join("\n")}

**Action:** Review these failures and ensure your coordination avoids similar issues.
`;
  } catch (e) {
    // Best effort - don't fail if memory unavailable
    console.warn("Failed to query eval failures:", e);
    return "";
  }
}

// ============================================================================
// Prompt Insights Integration
// ============================================================================

interface PromptInsightsOptions {
  role: "coordinator" | "worker";
  project_key?: string;
  files?: string[];
  domain?: string;
}

/**
 * Get swarm insights for prompt injection
 * 
 * Queries recent swarm outcomes and semantic memory to surface:
 * - Strategy success rates
 * - Common failure modes
 * - Anti-patterns
 * - File/domain-specific learnings
 * 
 * Returns formatted string for injection into coordinator or worker prompts.
 * 
 * @param options - Role and filters for insights
 * @returns Formatted insights string (empty if no data or errors)
 */
export async function getPromptInsights(
  options: PromptInsightsOptions,
): Promise<string> {
  try {
    if (options.role === "coordinator") {
      return await getCoordinatorInsights(options.project_key);
    } else {
      return await getWorkerInsights(options.files, options.domain);
    }
  } catch (e) {
    // Best effort - don't fail if data unavailable
    console.warn("Failed to query prompt insights:", e);
    return "";
  }
}

/**
 * Get coordinator-specific insights (strategy stats, anti-patterns)
 */
async function getCoordinatorInsights(project_key?: string): Promise<string> {
  try {
    // Import swarm-mail and swarm-insights modules
    const { createLibSQLAdapter, createSwarmMailAdapter, getGlobalDbPath } = await import("swarm-mail");
    const { getStrategyInsights, getPatternInsights, formatInsightsForPrompt } = await import("../swarm-insights.js");
    
    // Create libSQL database adapter using global DB path
    const globalDbPath = getGlobalDbPath();
    const dbAdapter = await createLibSQLAdapter({ url: `file:${globalDbPath}` });
    
    // Create swarm-mail adapter with database
    const adapter = createSwarmMailAdapter(dbAdapter, project_key || "default");
    
    // Query insights from the new data layer
    const [strategies, patterns] = await Promise.all([
      getStrategyInsights(adapter, ""),
      getPatternInsights(adapter),
    ]);
    
    // Bundle insights
    const bundle = {
      strategies,
      patterns,
    };
    
    // Format for prompt injection (<500 tokens)
    const formatted = formatInsightsForPrompt(bundle, { maxTokens: 500 });
    
    if (!formatted) {
      return "";
    }
    
    // Add section header
    return `
## 📊 Historical Insights

${formatted}

**Use these learnings when selecting decomposition strategies and planning subtasks.**
`;
  } catch (e) {
    console.warn("Failed to get coordinator insights:", e);
    return "";
  }
}

/**
 * Get worker-specific insights (file/domain learnings, common pitfalls)
 */
async function getWorkerInsights(
  files?: string[],
  domain?: string,
): Promise<string> {
  try {
    // Import swarm-mail and swarm-insights modules
    const { createLibSQLAdapter, createSwarmMailAdapter, getGlobalDbPath } = await import("swarm-mail");
    const { getFileInsights, getFileFailureHistory, formatInsightsForPrompt, formatFileHistoryWarnings } = await import("../swarm-insights.js");
    const memoryAdapter = await getMemoryAdapter();
    
    // Build query from files and domain
    let query = "";
    if (files && files.length > 0) {
      // Extract domain keywords from file paths
      const keywords = files
        .flatMap((f) => f.split(/[\/\\.]/).filter((part) => part.length > 2))
        .slice(0, 5);
      query = keywords.join(" ");
    } else if (domain) {
      query = domain;
    } else {
      return ""; // No context to query
    }
    
    // Query BOTH event store (via swarm-insights) AND semantic memory
    const [fileInsights, fileFailureHistory, memoryResult] = await Promise.all([
      // Get file-specific insights from event store
      (async () => {
        if (!files || files.length === 0) return [];
        try {
          const globalDbPath = getGlobalDbPath();
          const dbAdapter = await createLibSQLAdapter({ url: `file:${globalDbPath}` });
          const swarmMail = createSwarmMailAdapter(dbAdapter, "default");
          return await getFileInsights(swarmMail, files);
        } catch (e) {
          console.warn("Failed to get file insights from event store:", e);
          return [];
        }
      })(),
      
      // Get file failure history from review_feedback events
      (async () => {
        if (!files || files.length === 0) return [];
        try {
          const globalDbPath = getGlobalDbPath();
          const dbAdapter = await createLibSQLAdapter({ url: `file:${globalDbPath}` });
          const swarmMail = createSwarmMailAdapter(dbAdapter, "default");
          return await getFileFailureHistory(swarmMail, files);
        } catch (e) {
          console.warn("Failed to get file failure history from event store:", e);
          return [];
        }
      })(),
      
      // Get domain/file learnings from semantic memory
      memoryAdapter.find({
        query: `${query} gotcha pitfall pattern bug`,
        limit: 3,
      }),
    ]);
    
    // Bundle insights for formatting
    const bundle = {
      files: fileInsights,
    };
    
    // Format file insights using swarm-insights formatter
    const formattedFileInsights = formatInsightsForPrompt(bundle, { maxTokens: 300 });
    
    // Format file failure history warnings
    const formattedWarnings = formatFileHistoryWarnings(fileFailureHistory);
    
    // Format semantic memory learnings
    let formattedMemory = "";
    if (memoryResult.count > 0) {
      const learnings = memoryResult.results.map((r) => {
        const content = r.content.length > 150
          ? r.content.slice(0, 150) + "..."
          : r.content;
        return `- ${content}`;
      });
      
      formattedMemory = `## 💡 Relevant Learnings (from past agents)

${learnings.join("\n")}

**Check hivemind for full details if needed.**`;
    }
    
    // Combine all sources: file insights, warnings (before semantic memory), semantic memory
    const sections = [formattedFileInsights, formattedWarnings, formattedMemory].filter(s => s.length > 0);
    
    if (sections.length === 0) {
      return "";
    }
    
    return sections.join("\n\n");
  } catch (e) {
    console.warn("Failed to get worker insights:", e);
    return "";
  }
}
