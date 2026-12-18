# Swarmx Troubleshooting

Scope: issues specific to swarmx missions and OpenCode V2 coordination. For general CLI/plugin setup issues, run `swarm doctor` and see the root [README](../README.md).

## Hive unavailable
- Ensure `hive` shim or server is available.
- Run `swarm serve` to start the local durable server (default port 4483; `/events`, `/streams/:projectKey`, `/cells`).

## Grader unavailable
- Configure opencode model router preset (e.g. opencode-go) for heavy tier.
- Verify model availability with `swarm doctor`.

## Untracked files in review
- `swarm_complete` now stages untracked files with `git add -N` (best-effort).
- Ensure files_touched includes new files.

## Coordinator identity
- Run as canonical coordinator agent; otherwise swarm_set_budget/finish are refused.
