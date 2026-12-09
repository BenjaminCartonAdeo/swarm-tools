# Native `backend_complete` parity study

**Date:** 2026-12-09 · **Plan task:** Task 11 of `2026-12-08-swarmx-refonte-b.md` · **Design:** §3.5 last bullet
**Question:** can `runBackendComplete` stop spawning the legacy `swarm_complete` tool and close the Hive cell in-process through `hiveFor(...).closeCell(..., { completion_operation_id })` without losing a needed side effect?

**Sources read:** `packages/opencode-swarm-plugin/src/swarm-orchestrate.ts` (`swarm_complete`, definition at `975`, handler `async execute` `1055`–`~1790`) and `packages/swarm-mail/src/hive/adapter.ts` (`closeCell`, `219`–`283`).

## 1. Side effects of legacy `swarm_complete`

Rows are ordered as the handler runs them. "Needed" means: losing it under an in-process close would drop a gate or a durable record the mission depends on.

| # | Side effect | file:line | Verdict | Reason |
|---|---|---|---|---|
| 1 | Review gate (`getReviewStatus`, then durable `getDurableReviewApproval`) refuses/parks completion until approved | `swarm-orchestrate.ts:1078` (block `1070`–`1122`) | not needed | swarmx replaces it with its own ledger: a `backend_complete` effect is only planned after `swarm_review` approval (`commands.ts:166-182`). Re-checking the legacy in-memory/durable review state would be a second truth. |
| 2 | Required-argument validation (`bead_id`, `project_key`, `agent_name`, `summary`, `start_time`) | `swarm-orchestrate.ts:1055`–`1075` | not needed | The effect request is schema-validated in swarmx before it is stored; there is no free-form caller to guard. |
| 3 | Cell existence + already-closed + `operation_id` idempotency/conflict classification | `swarm-orchestrate.ts:1131`–`1178` | reimplement | `closeCell` already gives identical semantics (idempotent replay on the same identity, `OperationIdConflictError` on a different one, `219`–`242`). Native path gets it for free. |
| 4 | Agent-registration check (`getAgent`), warning only, non-fatal | `swarm-orchestrate.ts:1187` | not needed | Diagnostic only; it never blocks. swarmx knows the bound worker (`unit.worker_agent`). |
| 5 | `git add -N` staging of touched files, best-effort | `swarm-orchestrate.ts:1225` | not needed | Only affects the review diff built by the legacy review tool; swarmx reviews from ledger evidence (`effectiveCompletionFiles`). |
| 6 | **Verification gate** (`runVerificationGate`: typecheck / tests / UBS), blocks completion on failure | `swarm-orchestrate.ts:1234` | **needed** | This is the hard gate that keeps broken work out of `closed`. Nothing in swarmx today runs typecheck/tests at completion time. An in-process close would mark the cell done while the build is red — a silent gate drop. |
| 7 | Contract validation of `files_touched` against `files_owned` | `swarm-orchestrate.ts:1290` | not needed | Warning only, and the data (`files_owned`) comes from the legacy decomposition event, which swarmx does not write. swarmx enforces scope earlier with file reservations. |
| 8 | Self-evaluation refusal (`evaluation.passed === false` aborts) | `swarm-orchestrate.ts:1325`–`1349` | not needed | Coordinator review (`swarm_review`) is the authoritative gate in swarmx; a worker self-score is advisory. |
| 9 | **`adapter.closeCell(...)` with `completion_operation_id`** | `swarm-orchestrate.ts:1351` | reimplement | The one side effect an in-process close reproduces exactly; this is the candidate replacement. |
| 10 | DurableDeferred resolution keyed `deferred:<bead_id>` | `swarm-orchestrate.ts:1403` (block `1380`–`1412`) | not needed | swarmx has no deferred waiter: the coordinator observes work-unit state and effects, not a deferred URL. No consumer would be left hanging. |
| 11 | **`hive_sync` of the closed cell to `.hive/issues.jsonl`** | `swarm-orchestrate.ts:1431` | **needed** | The global DB is immediate, but the git-tracked export is how other instances/projects see the closure. Skipping it leaves the JSONL saying `open` after a successful completion. Design §6.4 lists this as an unproven write-parity risk; an in-process close does not address it. |
| 12 | `subtask_outcome` event via `createEvent` + `appendEvent` | `swarm-orchestrate.ts:1457` / `1471` | **needed** | Feeds the learning loop, `swarm stats`, and quality scoring. Dropping it silently starves every downstream consumer. |
| 13 | `linkOutcomeToDecisionTrace` | `swarm-orchestrate.ts:1485` | **needed** | Ties the outcome to the coordinator decision that produced it; without it decision-quality metrics lose the completion half of the pair. |
| 14 | `worker_completed` event (`createEvent` + `appendEvent`) | `swarm-orchestrate.ts:1510` | **needed** | Dashboard/observability signal (`swarm dashboard`, `swarm_signature`). A native close would make the worker vanish from the timeline. |
| 15 | Automatic hivemind memory store (`Bun.$ hivemind store …`) | `swarm-orchestrate.ts:1540` | **needed** | The prompt contract calls this "MANDATORY on successful completion". An in-process close removes the only automatic capture point; workers are only *asked* to store learnings, so real completions would lose them. |
| 16 | **`releaseSwarmFiles` of the agent's reserved files** | `swarm-orchestrate.ts:1564` | **needed** | Reservations are coordination locks (`swarmmail_reserve`). Not releasing them leaves the next cell blocked on files nobody holds. This is a correctness bug, not telemetry. |
| 17 | Outcome scoring: `scoreOutcome` / `scoreImplicitFeedback` / `storage.storeFeedback`, pattern maturity update | `swarm-orchestrate.ts:1590`–`1625` (`storeFeedback` at `1616`) | **needed** | Drives pattern maturity and anti-pattern promotion. Lose it and the learning system only ever sees manual signals. |
| 18 | Pattern observations from the epic description | `swarm-orchestrate.ts:1642`–`1710` | not needed | Surprising: the block builds a fresh `InMemoryPatternStorage()` per call, so nothing is persisted today. Porting it would persist more than the legacy path does — deliberately out of scope, not a regression. |
| 19 | Completion message broadcast via `sendSwarmMessage` (thread = epic id) | `swarm-orchestrate.ts:1734` | not needed | Informational; swarmx's completion signal is the ledger state transition, and the coordinator does not wait on mail. |
| 20 | Best-effort git commit auto-detection (`getGitCommitInfo`) | `swarm-orchestrate.ts:1124` | not needed | Only decorates the result text and the events of rows 12/14; swarmx carries the commit/evidence in the ledger. |

## 2. `closeCell` comparison

`packages/swarm-mail/src/hive/adapter.ts:219-283`:

- Throws `CellNotFoundError` for an unknown cell/key (`221`–`224`).
- Without `completion_operation_id`, closing an already-closed cell is a legacy silent no-op (`226`–`230`).
- With `completion_operation_id`, the same identity on a closed cell returns the cell unchanged; a different identity raises `OperationIdConflictError` (`231`–`238`, re-checked after a guarded batch at `270`–`280`).
- On a first close it appends exactly **one** `cell_closed` event (reason, `closed_by`, `files_touched`, `duration_ms`, `result`, `completion_operation_id`) and returns the updated cell (`240`–`283`).

So an in-process close is a faithful replacement for row 9/row 3 only. It emits no `subtask_outcome`, no `worker_completed`, no feedback, no mail, no reservation release, no `hive_sync`, no hivemind write, and it runs no verification gate.

## 3. Consequences for swarmx

If the coordinator's `swarm_complete` CLI call were replaced by a bare in-process `closeCell`:

1. **Correctness regressions:** unverified work reaches `closed` (row 6); the worker's file reservations stay held, blocking sibling cells (row 16); the git-tracked `.hive/issues.jsonl` diverges from the DB (row 11).
2. **Telemetry and learning regressions:** no `subtask_outcome` (row 12), no decision-trace link (row 13), no `worker_completed` (row 14), no implicit feedback or maturity update (row 17), no automatic memory capture (row 15). Every learning/observability surface degrades silently.
3. **What the ledger does cover:** review gating (row 1), scope (row 7), idempotency (row 3) via `closeCell`, and the completion signal itself (row 19).

The honest native path is therefore not "call `closeCell` instead": it is a port of rows 6, 11, 12, 13, 14, 15, 16 and 17 into `runBackendComplete`, plus a parity contract test proving the event/JSONL/reservation effects match the CLI path. That is a feature, not a study, and it is not in this plan's scope for Lot 1.

Rows 12–14 and 17 could in principle move to an event emitted by the ledger, but nothing in the current work-unit schema produces them, and row 6 (verification) has no swarmx equivalent until Lot 3's acceptance gates land.

**Verdict:** eight `needed` rows (6, 11, 12, 13, 14, 15, 16, 17) would be unimplemented by an in-process close. No flag-gated shortcut may ship while that is true.

Decision: NO-GO
