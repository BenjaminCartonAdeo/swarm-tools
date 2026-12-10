# Dead-code triage (repowise, `bacfeff`, 2026-12-09)

Source: `get_dead_code` on `benjamincartonadeo/swarm-tools`. 21 open findings:
18 unreachable files, 3 unused exports. The tool's `safe_to_delete_count` was 2.

The rule applied here: a static graph cannot see entry points, preloads, shipped
assets or CLI-run suites. Only the two findings the tool marks safe were deleted;
everything else is classified with the evidence, and the misnamed tests are
recorded as a decision, not silently removed.

## Deleted (2)

| Path | Symbol | Kind | Why |
|---|---|---|---|
| `packages/swarm-dashboard/src/lib/api.ts` | `getActiveSwarms` | unused_export | no importer in any package; dashboard suite green after removal |
| `packages/swarm-dashboard/src/lib/api.ts` | `getSwarmHistory` | unused_export | same |

## False positives — eval suites (7)

Eval files are entry points for `evalite`/`bun run eval:*`; nothing imports them.

`packages/swarm-evals/src/{strategy-selection,compaction-resumption,coordinator-session,compaction-prompt,decision-quality,swarm-decomposition,example}.eval.ts`

Decision: keep. A static graph cannot see the eval runner.

## Misnamed tests — never executed (7)

These use `-test` or `.evalite-test` instead of `.test`, so neither `bun test`
nor the eval runner discovers them. They are not dead code; they are tests that
silently do not run.

| Path | Lines |
|---|---|
| `packages/swarm-mail/src/streams/store.integration-test.ts` | 682 |
| `packages/swarm-mail/src/streams/effect/cursor.integration-test.ts` | 400 |
| `packages/swarm-mail/src/streams/effect/ask.integration-test.ts` | 321 |
| `packages/swarm-evals/src/scorers/coordinator-discipline.evalite-test.ts` | 539 |
| `packages/swarm-evals/src/lib/data-loader.evalite-test.ts` | 289 |
| `packages/swarm-evals/src/scorers/index.evalite-test.ts` | 146 |
| `packages/swarm-evals/src/scorers/outcome-scorers.evalite-test.ts` | 27 |

Decision: **rename or delete in a dedicated change**, not here. Renaming them to
`.test.ts` / `.integration.test.ts` may surface real failures; that is a separate
commit with its own triage. Recorded so the loss of coverage is not invisible.

## To review (5)

| Path | Kind | Note |
|---|---|---|
| `packages/swarm-mail/src/streams/migrate-timestamps.ts` | unreachable_file | looks like a one-off migration script; keep if it is still an operator tool |
| `packages/swarm-mail/src/hive/blocked-cache.ts` | unreachable_file | 25 lines, no importer; candidate after checking dynamic use |
| `packages/opencode-swarm-plugin/src/plugin.ts` | unreachable_file | alternate entry point; check `package.json` `exports` before touching |
| `packages/opencode-swarm-plugin/test-preload.ts` | unreachable_file | may be referenced by a bunfig or a test script |
| `packages/swarm-dashboard/src/lib/api.ts` | `getStats` (unused_export) | medium confidence, 9 lines; kept because the tool did not mark it safe |

## What this triage does not cover

`unused_internal` (12 findings) is withheld by repowise: its precision is below
the publishing bar on TS. Do not act on that class without a compiler-level check.
