---
"swarm-queue": minor
---

> “Any fool can write code that a computer can understand. Good programmers write code that humans can understand.”
> — Martin Fowler, *Refactoring* (1999)

## 🐝 Compatibility wrappers restored, notification layer retired

**What changed:** The deprecated compatibility wrappers `createQueue`, `createWorker`, `success`, `failure` and the supporting `WorkerClient` / `JobProcessor` types are restored in the root entry point as thin delegates to `createSwarmQueue`, `createSwarmWorker` and `JobResult` builders. The notification layer (`QueueNotifier`, `createQueueNotifier`), queue event system (`createQueueEvent`, event payload types), connection helpers (`createConnection`, `closeConnection`), the sample `pdf-brain-worker` and the unused `nanoid` / `zod` dependencies were removed. `runSandboxed` keeps `nice` and bash `ulimit -v` resource limits via `SandboxConfig` / `DEFAULT_SANDBOX_CONFIG`; optional `systemd-run` cgroup isolation (`useSystemd`, `isSystemdAvailable`) was removed.

**Why it matters:** Existing call sites of the original 0.1.0 convenience API keep working against the single `createSwarmQueue` / `createSwarmWorker` implementation, while the retired layers had no remaining callers and carried extra configuration surface.

**Assumed losses:** Notifications, queue events and connection helpers are not reintroduced. Sandbox limits are best-effort (`nice` plus `ulimit -v` in a shell wrapper), with no systemd cgroup memory limit or `systemd-run` isolation; this is not a hard security boundary.

**Migration and rollback:** Prefer `createSwarmQueue` / `createSwarmWorker`; use the deprecated wrappers only for compatibility, noting that `WorkerClient.stop()` maps to the worker's pause and `close()` closes it. Remove `useSystemd` / `isSystemdAvailable` usage, and observe BullMQ events directly or keep a separate notification layer if needed. Job payload shapes and Redis queue data are unchanged, so rolling back does not require data migration.
