# @benjamin/swarmx

OpenCode V2 plugin for swarm mission orchestration: dispatch gating, idempotent ledger settlement, compaction contributions, and a token-pressure watchdog.

> Status: private preview `0.1.0`. Peer dependency: `@opencode/plugin ^2.2.7`.

## Install (local/workspace)

The plugin is resolved from `node_modules` via a `file:` dependency declared in your `.opencode/package.json` — no source code needs to be copied into `.opencode/plugins/`.

From your project's `.opencode` directory:

```json
{
  "dependencies": {
    "@benjamin/swarmx": "file:../path/to/packages/swarmx"
  }
}
```

```bash
bun install
```

## OpenCode configuration

`.opencode/opencode.json`:

```json
{
  "plugins": ["@benjamin/swarmx"]
}
```

## CLI

The package exposes a `swarmx` bin that installs and manages the bundled OpenCode assets (agents, the `/swarmx` command, and skills) into a target `.opencode` directory. A manifest at `.swarmx/manifest.json` records the installed version and per-file sha256 hashes so commands only touch managed files.

```bash
swarmx install              # copy assets into ./.opencode (or use --target <dir>)
swarmx upgrade              # update changed managed assets from the manifest
swarmx doctor               # verify installed assets and manifest
swarmx uninstall            # remove only managed assets
```

Useful flags: `--global` (target `~/.config/opencode`), `--target <dir>` / `-t` (explicit target directory), and `--json`.

`swarmx install` copies:

- `agents/swarm/*` (coordinator, worker, planner, researcher)
- `commands/swarmx.md` (the `/swarmx` command)
- `skills/*` (including `swarm-worker-protocol`, `swarmx-runbooks`, `swarm-coordination`, `swarm-jira-import`)
- `plugins/swarmx.js` (the plugin bundle)
- `.swarmx/manifest.json` (install manifest)

The `/swarmx` command supports flags such as `--fast`, `--auto`, `--confirm-only`, `--grill`, `--jira <KEY>`, `--max-spawns <N>`, `--max-iterations <N>`, and `--accept-risk`. See `docs/` for the architecture and feature walkthroughs.

## Build & test

From `packages/swarmx`:

```bash
bun run build
bun run typecheck
bun test
```

## License

MIT
