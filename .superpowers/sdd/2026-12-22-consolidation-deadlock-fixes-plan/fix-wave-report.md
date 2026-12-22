# Fix wave report — consolidation deadlock fixes

## Changes

- Updated `close()` so both `cancel` and `abandon` escalate a mission already closing with `finish`, and both intents use the cascade/forced-close path; only `finish` uses the plain finish path.
- Added `swarm_finish` coverage for abandoning a live `RESERVED` unit and for escalating an already-`CLOSING` finish to abandon. Both assert the mission closes `ABANDONED` / `abandoned` and the unit becomes `ABANDONED`.
- Restored the unknown-agent error code from `invalid_input` to `agent_unknown` in `runSetAgent`, preserving its existing canonicalization and message.
- Added the requested comment at the consolidation refused-protocol throw about retry reuse via deterministic `operation_id`.

## TDD evidence

- RED: the new live-unit coverage initially exposed incorrect unit-state assumptions (`CANCELLED` expected, actual `ABANDONED`); after correcting the assertions to the established cascade result, tests exercise the intended behavior. The pre-fix close-path run also showed the direct abandon path did not cascade the live unit; the escalation fixture was then made explicit by beginning a finish close in the store before calling the abandon tool.
- GREEN: final targeted suite passed: 81 tests across 7 files, 0 failures.
- Typecheck passed with `bun run typecheck` (`tsc --noEmit`).

## Files changed

- `packages/swarmx/src/workunit/commands.ts`
- `packages/swarmx/src/tools/roster.ts`
- `packages/swarmx/src/tools/consolidation.ts`
- `packages/swarmx/tests/finish-paths.test.ts`

## Concerns

- No known concerns. The mandated reason parsing and consolidation error handling were left unchanged.
