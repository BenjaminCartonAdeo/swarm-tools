---
"opencode-swarm-plugin": minor
---

## 🐝 `hive_sync` Learns to Stay Local

    .-.
   (o o)  "Synced. Pushed? Ask me."
   | O |
    '-'

`hive_sync` now accepts `push?: boolean` (default `true`). With `push: false` the
tool still flushes cells and memories to `.hive/` and commits them — it simply
never invokes `git push`. Swarmx passes `push: false` automatically while the
session has an OPEN mission, so a half-finished mission can no longer publish
its state to the remote. An explicit `push` passed by the caller always wins.

**What changed:**
- `hive_sync({ push?: boolean })`, defaulting to `true`.
- `push: false` returns `Hive synced successfully (push disabled)`.
- Swarmx injects `push: false` for OPEN missions unless the caller was explicit.

**Why it matters:** mission progress is local until the mission closes; publishing
mid-mission leaked intermediate state and invited rebase conflicts.

**Backward compatible:** omitting `push` keeps the previous push-always behaviour.

> "Make it work, make it right, make it fast."
> — Kent Beck, *Test-Driven Development: By Example* (2002)
