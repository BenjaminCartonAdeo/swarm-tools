---
"swarm-tools": minor
---

> “Programs must be written for people to read, and only incidentally for machines to execute.”
> — Harold Abelson and Gerald Jay Sussman, *Structure and Interpretation of Computer Programs* (1985)

## 🐝 One dependency-free schema source for both MCP servers

**What changed:** Added `src/tool-schemas.ts` exporting `SWARM_TOOL_SCHEMAS` (the canonical `SWARM_TOOLS` list) and `jsonSchemaToZodShape()`. The bundled stdio MCP server now builds its registrations from this module instead of importing the full plugin index. `jsonSchemaToZodShape()` accepts array parameters as real arrays or JSON-encoded strings (the MCP protocol flattens array schemas), supports nested objects with passthrough, and falls back to `z.unknown()` for new property shapes. Hivemind content dedup now uses a SHA-1 hash over the first 100 characters, and internal helper/type exports were trimmed (`getGlobalProjectKey`, `MemoryResponse`, `hashContent`, `ACTIVE_MEMORY_HASH_LIMIT`, fixture and pattern types).

**Why it matters:** The `swarm-tools` and `claude-code-swarm-plugin` MCP servers now read the same canonical names, descriptions and JSON schemas, so the tool surface is maintained once and array arguments survive MCP flattening without drift.

**Migration and rollback:** Root package exports and MCP tool names are unchanged. Callers importing removed deep helpers/types must drop those imports. The dedup hash is in-session only, so there is no persisted data to migrate. Rolling back returns the swarm-tools MCP fallback to the plugin index and restores the removed internal exports; the Claude plugin carries its own schema copy again.
