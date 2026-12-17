# swarm-tools

OpenClaw/Clawdbot plugin for swarm coordination: hivemind memory, Hive cells, and swarm workflows.

Published on npm as `swarm-tools` (current version `0.59.7`). This package is an OpenClaw/Clawdbot plugin package; it does not declare a CLI bin. All tool execution delegates to the `swarm` CLI from [`opencode-swarm-plugin`](https://www.npmjs.com/package/opencode-swarm-plugin).

## Installation

### 1. Install the swarm CLI (required)

```bash
npm install -g opencode-swarm-plugin
# or
bun add -g opencode-swarm-plugin

swarm --version
```

### 2. Install the plugin

Install `swarm-tools` through your OpenClaw/Clawdbot plugin installation flow (the package exposes its plugin entry at `index.ts` via `openclaw.extensions` / `clawdbot.extensions`).

## Configuration

Add the plugin entry to `~/.clawdbot/clawdbot.json` (or the OpenClaw equivalent):

```json
{
  "plugins": {
    "entries": {
      "swarm-tools": {
        "enabled": true,
        "autoRecall": true,
        "autoCapture": true,
        "maxRecallResults": 3,
        "minScore": 0.55,
        "memoryScope": "global"
      }
    }
  }
}
```

Additional options supported by the plugin include `dedupScore`, `globalMemoryPath` (default `~/clawd`), `decayTierFilter`, `extractEntitiesOnCapture`, `recallCooldownMs`, `maxCapturePerTurn`, `captureContentLimit`, `recallContentLimit`, and `debug`.

## Features

### Automatic Context Injection (Recall)

Before an agent starts, hivemind is queried and relevant memories are injected:

```
before_agent_start → hivemind recall → inject into context
```

### Automatic Capture

At the end of an agent turn, important information can be stored back to hivemind:

```
agent_end → hivemind capture → persists across sessions
```

### Tools

- **Hive (Cells)**: `hive_cells`, `hive_projects`, `hive_create`, `hive_create_epic`, `hive_update`, `hive_close`, `hive_ready`, `hive_query`
- **Hivemind (Memory)**: `hivemind_find`, `hivemind_store`, `hivemind_get`, `hivemind_stats`
- **Swarmmail (Coordination)**: `swarmmail_init`, `swarmmail_reserve`, `swarmmail_release`, `swarmmail_send`, `swarmmail_inbox`
- **Swarm (Orchestration)**: `swarm_decompose`, `swarm_spawn_subtask`, `swarm_progress`, `swarm_complete`, `swarm_review`, `swarm_status`

The package also bundles a fallback MCP server (`bin/mcp-server.js`, not a CLI bin) that shells out to `swarm tool <name> --json` and exposes the same tool set.

## Workflow

```
User: /swarm "add user auth"
       ↓
Coordinator: swarm_decompose → hive_create_epic (cells in the Hive)
       ↓
Coordinator: swarm_spawn_subtask × N → parallel workers
       ↓
Workers: swarmmail_reserve → work → hivemind_store → swarm_complete
       ↓
Coordinator: swarm_review → merge → ship
```

## Architecture

```
┌─────────────────┐
│  Clawdbot /     │
│  OpenClaw       │
└────────┬────────┘
         │
    ┌────▼────┐
    │ Plugin  │ ← api.registerTool(), api.on(hook)
    └────┬────┘
         │ exec("swarm tool <name> --json")
    ┌────▼────┐
    │  swarm  │ ← CLI from opencode-swarm-plugin
    │   CLI   │
    └────┬────┘
         │
    ┌────▼──────────────────────────┐
    │ ~/.config/swarm-tools/swarm.db│ ← single global libSQL DB
    │ ├── Hive (cells)              │
    │ ├── Hivemind (memories)       │
    │ └── Swarmmail (events)        │
    └───────────────────────────────┘
```

## License

MIT
