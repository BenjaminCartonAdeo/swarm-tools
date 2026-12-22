---
"opencode-swarm-plugin": minor
"swarm-mail": patch
---

## 🐝 Durable Mission Lifecycle, Workspace Identity and Bounded Review Gates

The swarm's mission state is now durable end to end: missions survive restarts,
sessions know which workspace they belong to, and reviews can no longer hang or
run unbounded.

> "A distributed system is one in which the failure of a computer you didn't even know existed can render your own computer unusable."
> — Leslie Lamport

**What changed:**

- **Event ledger + reason codes** — every state transition is appended to a
  ledger with a machine-readable reason code, so a mission's history can be
  replayed and audited instead of inferred.
- **Workspace identity** — `WorkspaceResolver` gives each session a stable
  identity, with a `project_key` alias for backward compatibility.
- **Close drain / outcome / cell projection** — closing a mission drains its
  in-flight units, records a final outcome and projects the result onto cells.
- **Leases, heartbeat, reaper, reconcile** — work units hold leases; a reaper
  reclaims expired ones and reconcile repairs interrupted transitions.
- **Bounded review gates** — review gates are bounded, support waivers and
  carry a `completion_source`, so a review can't block a mission forever.
- **`protocol_mode` at creation** — the protocol mode is frozen when a mission
  is created instead of drifting mid-flight.
- **Ledger-first observability** — inspect/query tools read from the ledger
  first, giving one consistent source of truth for dashboards and debugging.
- **Worktree checkpoints and destructive-op guards** — worktrees record
  checkpoints and destructive operations are guarded before they run.
- **Legacy debt removal** — dead paths and legacy shims were deleted rather
  than kept behind flags.

**Why it matters:** missions can now crash, restart or be abandoned without
losing state or leaking leases, and reviews stay bounded and attributable.
