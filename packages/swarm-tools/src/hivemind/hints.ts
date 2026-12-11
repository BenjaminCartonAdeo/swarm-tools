/**
 * HATEOAS-style hints appended to hivemind tool responses.
 *
 * The hints are advisory only: if the payload cannot be parsed as JSON the
 * raw result is returned untouched.
 */

/**
 * Add contextual hints to hivemind_find responses
 */
export function addHivemindFindHints(resultJson: string, params: Record<string, unknown>): string {
  try {
    const result = JSON.parse(resultJson);
    if (!result.success) return resultJson;

    const data = result.data || result;
    const results = data.results || [];
    const count = results.length;
    const query = params.query as string;
    const limit = (params.limit as number) || 5;
    const fts = params.fts as boolean;
    const expand = params.expand as boolean;

    const hints: string[] = [];

    // Result count hints
    if (count === 0) {
      hints.push(`No results found. Try: hivemind_find({query: '<broader topic>'}) or add fts: true for full-text search`);
    } else if (count === 1) {
      hints.push(`Low results (1 match). Try fts: true for full-text search or broaden your query`);
    } else if (count >= limit) {
      hints.push(`Found ${count} results (limit reached). For more results, increase limit or narrow your query`);
    } else if (count > 1 && count < 5) {
      hints.push(`Found ${count} results. For more context try: hivemind_find({query: '${query} gotchas'})`);
    }

    // Feature suggestion hints
    if (!expand && count > 0) {
      hints.push(`Tip: Use expand: true for full content with surrounding context`);
    }

    if (!fts && count < 3) {
      hints.push(`Tip: Try fts: true for literal/full-text matching instead of semantic search`);
    }

    // Add related query suggestions based on results
    if (count > 0) {
      const firstResult = results[0];
      const tags = firstResult.metadata?.tags || [];
      if (tags.length > 0) {
        const tag = tags[0];
        hints.push(`Related: Try hivemind_find({query: '${tag}'}) to explore similar memories`);
      }
    }

    // Append hints to result
    if (hints.length > 0) {
      result.hints = hints;
    }

    return JSON.stringify(result, null, 2);
  } catch {
    return resultJson;
  }
}

/**
 * Add contextual hints to hivemind_store responses
 */
export function addHivemindStoreHints(resultJson: string, params: Record<string, unknown>): string {
  try {
    const result = JSON.parse(resultJson);
    if (!result.success) return resultJson;

    const information = params.information as string;
    const tags = params.tags as string;
    const hints: string[] = [];

    // Success hints
    hints.push(`Stored! Memory is now searchable via hivemind_find`);

    // Tag suggestions
    if (!tags || tags.trim() === "") {
      hints.push(`Tip: Add tags to improve discoverability: hivemind_store({information: '...', tags: 'topic,context'})`);
    }

    // Related memory check
    const shortened = information.slice(0, 100);
    hints.push(`Related memories may exist. Consider: hivemind_find({query: '${shortened.slice(0, 50)}'})`);

    // Feature hints
    if (!params.extractEntities) {
      hints.push(`Tip: Use extractEntities: true to auto-extract entities from content`);
    }

    if (!params.autoLink) {
      hints.push(`Tip: Use autoLink: true to automatically link to related memories`);
    }

    // Append hints to result
    if (hints.length > 0) {
      result.hints = hints;
    }

    return JSON.stringify(result, null, 2);
  } catch {
    return resultJson;
  }
}
