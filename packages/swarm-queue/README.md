# swarm-queue

Distributed job queue for swarm multi-agent coordination, built on [BullMQ](https://docs.bullmq.io/) and Redis (`ioredis`).

Current version: `0.1.0` (public npm package). This is a library package with no CLI bin.

## Install

```bash
bun add swarm-queue
```

Requires a running Redis instance for queue storage.

## Usage

```typescript
import { createSwarmQueue, createSwarmWorker } from "swarm-queue";

// Producer: add jobs
const queue = createSwarmQueue({
  name: "swarm-jobs",
  connection: { host: "localhost", port: 6379 },
});

const jobId = await queue.addJob("analyze", { file: "src/auth.ts" }, { priority: 1 });

// Worker: process jobs on the same queue
const worker = createSwarmWorker(
  {
    queueName: "swarm-jobs",
    connection: { host: "localhost", port: 6379 },
  },
  async (job) => {
    return { success: true, data: { processed: job.data.type } };
  }
);

await worker.start();
```

Key exports from the package root:

- `createSwarmQueue` / `SwarmQueue` - add, query, remove jobs and read queue metrics
- `createSwarmWorker` / `SwarmWorker` - process jobs with optional sandboxing (`runSandboxed`, `DEFAULT_SANDBOX_CONFIG`)
- Types: `QueueConfig`, `WorkerConfig`, `JobData`, `JobOptions`, `JobResult`, `QueueClient`
- Deprecated compatibility wrappers: `createQueue`, `createWorker`, `success`, `failure`

Configuration defaults to Redis at `localhost:6379` when `connection` is omitted.

## OpenCode plugin tools

`opencode-swarm-plugin` exposes queue operations as tools backed by this package:

- `queue_submit` - submit a job with type, payload, priority, delay, attempts
- `queue_status` - get job status by ID
- `queue_list` - list jobs by state (waiting, active, completed, failed, delayed)
- `queue_cancel` - cancel/remove a job by ID

## Development

```bash
bun run build
bun run typecheck
bun test
```

Integration tests require Redis:

```bash
bun run test:integration
```

## License

MIT
