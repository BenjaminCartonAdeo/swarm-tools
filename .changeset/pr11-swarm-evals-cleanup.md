---
"@swarmtools/evals": minor
---

> “Not everything that can be counted counts, and not everything that counts can be counted.”
> — William Bruce Cameron, *Informal Sociology* (1963)

## 🐝 Dead evalite suites and loaders removed

**What changed:** Removed the unused evalite suites and stubs (`example.eval.ts`, coordinator-discipline/outcome-scorers/index evalite tests), the unused `compaction-loader` and its tests, `fixtures/cass-baseline.ts`, `evalite.config.ts.bak`, `eval-results.json`, and the `vitest` devDependency. Internal fixture/scorer types are no longer exported, and the package docs' file listings were updated for the removed example eval.

**Why it matters:** Those files were not wired to the published entry point (`src/index.ts` remains a placeholder) and added dead maintenance surface plus an unused test runner dependency. The remaining eval suites, fixtures, scorers and `evalite` dependency stay in place.

**Migration and rollback:** No consumer-facing API or export changed. Local scripts that reference the removed evalite test files or `compaction-loader` must drop those targets and keep using the remaining bun/evalite suites. Rolling back restores the removed files and `vitest`; there is no data migration.
