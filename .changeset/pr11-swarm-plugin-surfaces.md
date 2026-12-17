---
"opencode-swarm-plugin": minor
"claude-code-swarm-plugin": minor
---

> « Il semble que la perfection soit atteinte non quand il n'y a plus rien à ajouter, mais quand il n'y a plus rien à retirer. »
> — Antoine de Saint-Exupéry, *Terre des hommes* (1939)

## 🐝 Restored session tools, lighter plugin surface

**What changed:** The `swarm_branch` and `swarm_return` session tools are restored to the orchestration tool set, and all 11 public exports of the `./eval-capture` subpath are back (`DEFAULT_EVAL_DATA_PATH`, `getEvalDataPath`, `ensureEvalDataDir`, `appendEvalRecord`, `readEvalRecords`, `readPartialRecords`, `updateEvalRecord`, `PartialEvalRecord`, `captureHumanFeedback`, `exportForEvalite`, `getEvalDataStats`). Dead or duplicated plugin surfaces were removed: hooks, ralph supervisor/schemas, error-enrichment, build/cache helpers, post-compaction tracker, eval-learning and swarm-insights cache/util. The `claude-code-swarm-plugin` MCP server now reads the canonical dependency-free schema module from `swarm-tools` instead of its own 500-line `TOOL_DEFINITIONS` copy.

**Why it matters:** Session branching/restore tooling and the eval-capture contract remain available to existing callers, while the plugin sheds modules that carried external services, duplicate schema lists and extra dependencies (`ioredis`, `minimatch`, `pino-roll`).

**Assumed losses:** The rate limiter is now per-process and in-memory (`InMemoryRateLimiter` / `getRateLimiter()`): the Redis and SQLite backends are gone, so limits reset on restart and are not shared across processes. The automatic pre-decomposition research phase (`runResearchPhase`, `swarm_research_phase`) is removed; research is now a manual coordinator step using `swarm_spawn_researcher` (the researcher prompt helper remains). The Claude MCP server no longer exposes the `ralph_*` tools.

**Migration and rollback:** Drop deep imports of removed modules and removed exports (`CLIToolName`, `DEFAULT_STORAGE_CONFIG`). Replace `createRateLimiter`, `RedisRateLimiter`, `SqliteRateLimiter`, `setRateLimiter`, `resetRateLimiter` and Redis configuration with the in-memory limiter or an external rate limiter; accept per-process enforcement. Call `swarm_spawn_researcher` explicitly when the coordinator needs research. Claude MCP clients and scripts must stop calling `ralph_*`. The `./eval-capture` data format is unchanged. Rolling back restores the previous modules and dependencies; the plugin performs no data migration.
