# Production score baseline and arithmetic

Snapshot: repowise index `6453061`, measured 2026-12-10. Source data:
`docs/production-score-baseline.json`; projection: `bun scripts/score-snapshot.ts`.

## The number and its two penalties

Repowise scores a file `10 − structure_deduction − history_deduction`, then
averages over the **production** files.

- Production: **371 files**, average **5.77**.
- Same scope with the git-derived half removed (`counts: "code_shape"`): **6.29**.
  History therefore costs **0.52** on average — real, but not the main driver.
- The worst 30 production files average **3.9**: eight are under 3/10, twenty-two
  under 5/10.

The low score is the **legacy mass** (many files between 2 and 6), not a few
outliers: in a 371-file mean, one file at 1/10 instead of 9/10 moves the average
by 0.02.

## Arithmetic

- `+1` point recovered on one file = `1/371 = +0.0027` on the mean.
- The worst 30 files carry **≈131 structure points**. Closing all of them is
  worth **+0.35** (5.77 → 6.12).
- The batch minimums below sum to **81 points** (artifacts 19 + A 15 + B 12 +
  C 20 + D 10 + E 5) = **+0.22**, i.e. **6.00**.
- **Goal 6.00. Stretch 6.10** (≈122 points). Anything above ~6.12 requires the
  5–6 cohort beyond the worst 30.

## Batches

| Batch | Files | Structure | Minimum to recover |
|---|---|---|---|
| artifacts | generated bundle, example template | 19.1 | 19 (remove from the measured set) |
| A — swarmx core | index, store, state, commands, tools/review, migrate, cli, bin/swarmx | 31.3 | 15 |
| B — plugin text | prompts, decompose, insights, agent-mail, review, verify, consolidate-db | 29.5 | 12 |
| C — plugin monoliths | orchestrate, bin/swarm, hive, plugin/index, compaction-hook | 27.9 | 20 |
| D — swarm-mail/swarmx | adapter, merge, hive/store, streams/store, store-drizzle, effects, projection | 17.9 | 10 |
| E — tools | swarm-tools/index | 5.1 | 5 |

## Measurement caveat

Repowise Hosted indexes the **default branch**. Work on a feature branch cannot
be measured per batch; the batches are validated by the test suites and CI, and
the score delta is measured **after merge** with `repowise publish` then
`get_health({ scope: "production" })` + `counts: "code_shape"`.

Per-batch, the plan records the structure expected from the file list. If the
merge lands the branch and the final delta is under the batch minimums, the gap
is reported in points, not rounded away.

## Stop rules

- Stop a file when its remaining recoverable gain is under **+0.2** (repowise's
  `fix_first` states it).
- Do not touch files already above 7/10: their remaining gain is small and their
  churn would cost history.
- A batch that misses its minimum is reported; it is not silently retried.
