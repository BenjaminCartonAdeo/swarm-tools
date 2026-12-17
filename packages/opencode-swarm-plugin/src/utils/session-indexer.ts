/**
 * Session Indexer Factory
 *
 * Shared construction of a SessionIndexer with Ollama embedding defaults.
 * Callers own their own caching; this only assembles the dependencies.
 */

import { makeOllamaLive, SessionIndexer, type SwarmDb } from "swarm-mail";

/**
 * Create a SessionIndexer bound to the given database.
 *
 * @param db - Drizzle database used for session/memory storage
 * @returns SessionIndexer using env-configured Ollama (host + embedding model)
 */
export function createSessionIndexer(db: SwarmDb): SessionIndexer {
	const ollamaLayer = makeOllamaLive({
		ollamaHost: process.env.OLLAMA_HOST || "http://localhost:11434",
		ollamaModel: process.env.OLLAMA_MODEL || "mxbai-embed-large",
	});

	return new SessionIndexer(db, ollamaLayer);
}
