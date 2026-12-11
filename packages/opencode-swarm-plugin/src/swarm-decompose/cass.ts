/**
 * Swarm Decompose — CASS history integration
 *
 * Queries CASS for similar past tasks and formats them for the prompt.
 */
// ============================================================================
// CASS History Integration
// ============================================================================

/**
 * CASS search result from similar past tasks
 */
export interface CassSearchResult {
  query: string;
  results: Array<{
    source_path: string;
    line: number;
    agent: string;
    preview: string;
    score: number;
  }>;
}

/**
 * CASS query result with status
 */
export type CassQueryResult =
  | { status: "unavailable" }
  | { status: "failed"; error?: string }
  | { status: "empty"; query: string }
  | { status: "success"; data: CassSearchResult };

/**
 * Query CASS for similar past tasks
 *
 * @param task - Task description to search for
 * @param limit - Maximum results to return
 * @returns Structured result with status indicator
 */
export async function queryCassHistory(
  task: string,
  limit: number = 3,
): Promise<CassQueryResult> {
  // Check if CASS is available
  try {
    const result = await Bun.$`cass search ${task} --limit ${limit} --json`
      .quiet()
      .nothrow();

    if (result.exitCode !== 0) {
      const error = result.stderr.toString();
      console.warn(
        `[swarm] CASS search failed (exit ${result.exitCode}):`,
        error,
      );
      return { status: "failed", error };
    }

    const output = result.stdout.toString();
    if (!output.trim()) {
      return { status: "empty", query: task };
    }

    try {
      const parsed = JSON.parse(output);
      const searchResult: CassSearchResult = {
        query: task,
        results: Array.isArray(parsed) ? parsed : parsed.results || [],
      };

      if (searchResult.results.length === 0) {
        return { status: "empty", query: task };
      }

      return { status: "success", data: searchResult };
    } catch (error) {
      console.warn(`[swarm] Failed to parse CASS output:`, error);
      return { status: "failed", error: String(error) };
    }
  } catch (error) {
    console.error(`[swarm] CASS query error:`, error);
    return { status: "unavailable" };
  }
}

/**
 * Format CASS history for inclusion in decomposition prompt
 */
export function formatCassHistoryForPrompt(history: CassSearchResult): string {
  if (history.results.length === 0) {
    return "";
  }

  const lines = [
    "## Similar Past Tasks",
    "",
    "These similar tasks were found in agent history:",
    "",
    ...history.results.slice(0, 3).map((r, i) => {
      const preview = r.preview.slice(0, 200).replace(/\n/g, " ");
      return `${i + 1}. [${r.agent}] ${preview}...`;
    }),
    "",
    "Consider patterns that worked in these past tasks.",
    "",
  ];

  return lines.join("\n");
}
