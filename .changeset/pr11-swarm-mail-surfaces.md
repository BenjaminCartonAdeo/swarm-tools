---
"swarm-mail": major
---

> « Simplicity is prerequisite for reliability. »
> — Edsger W. Dijkstra, *EWD498* (1975)

## 🐝 Surface cleanup, public stream types and DurableDeferred

**What changed:** Legacy and duplicated modules were removed: `agent-mail`, legacy projections, the unused Effect services (`ask`, `cursor`, `layers`, `lock`, `mailbox`), client-buffer, legacy hive operations/comments/labels/validation, session-export and legacy hive migration helpers. The package drops `@ai-sdk/anthropic`, `minimatch` and `proper-lockfile` dependencies. On the public entry point, the durable deferred promise family is now exported (`createDeferred`, `DurableDeferred`, `DurableDeferredLive`, `resolveDeferred`, `rejectDeferred`, `cleanupDeferreds`, `NotFoundError`, `TimeoutError` and config/handle types) together with the stream event payload types. `checkSwarmHealth` keeps its export name; its source moved from `streams/agent-mail` to `streams/swarm-mail`.

**Why it matters:** Callers can reach durable deferred promises and stream event payload types from the single public entry point without importing deep paths, while removed modules either duplicated surviving paths or had no remaining callers.

**Migration and rollback:** This is a breaking change that removes public exports, so `swarm-mail` receives a major version bump (2.0.0). Remove imports of deleted deep modules and of the dropped exports `getLibSQLDatabasePath` (use the remaining `getSwarmMailLibSQL` helpers), `migrateLegacyHive` and `LegacyHiveMigrationSummary`; the pure legacy transformer functions (`transformIssue`, `transformEvent`, `transformDependency`) remain. Import `DurableDeferred` and deferred helpers from the package root. No schema migration is introduced by this changeset (Hive v11/v12 migrations are documented separately). Rolling back restores the removed modules and dependencies and removes the newly exported deferred/event types; no data migration is required.
