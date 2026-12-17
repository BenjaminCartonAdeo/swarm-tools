/**
 * Tests for deprecated compatibility wrappers in index.ts
 */

import { afterAll, describe, test, expect, beforeEach, spyOn } from "bun:test";
import type { Job as BullJob } from "bullmq";
import * as clientModule from "./client";
import * as workerModule from "./worker";
import { createQueue, createWorker, success, failure } from "./index";
import type { JobData, QueueConfig, WorkerConfig } from "./types";

const createSwarmQueueCalls: QueueConfig[] = [];
const createSwarmWorkerCalls: Array<{
  config: WorkerConfig;
  processor: (job: BullJob<JobData>) => Promise<unknown>;
}> = [];
const workerCalls: string[] = [];

const queueStub = { kind: "queue" };
const workerStub = {
  start: async () => {
    workerCalls.push("start");
  },
  pause: async () => {
    workerCalls.push("pause");
  },
  close: async () => {
    workerCalls.push("close");
  },
};

// Spy on the real modules instead of mock.module: Bun's module mocks are
// process-global and leak into the other test files of this package.
const createSwarmQueueSpy = spyOn(clientModule, "createSwarmQueue").mockImplementation(
  (config: QueueConfig) => {
    createSwarmQueueCalls.push(config);
    return queueStub as unknown as clientModule.SwarmQueue;
  },
);

const createSwarmWorkerSpy = spyOn(workerModule, "createSwarmWorker").mockImplementation(
  ((config: WorkerConfig, processor: (job: BullJob<JobData>) => Promise<unknown>) => {
    createSwarmWorkerCalls.push({ config, processor });
    return workerStub;
  }) as unknown as typeof workerModule.createSwarmWorker,
);

afterAll(() => {
  createSwarmQueueSpy.mockRestore();
  createSwarmWorkerSpy.mockRestore();
});

describe("compatibility wrappers", () => {
  beforeEach(() => {
    createSwarmQueueCalls.length = 0;
    createSwarmWorkerCalls.length = 0;
    workerCalls.length = 0;
  });

  test("createQueue delegates to createSwarmQueue with the same config", async () => {
    const config: QueueConfig = {
      name: "compat-queue",
      connection: { host: "localhost", port: 6379 },
    };

    const queue = await createQueue(config);

    expect(queue).toBe(queueStub as never);
    expect(createSwarmQueueCalls).toHaveLength(1);
    expect(createSwarmQueueCalls[0]).toBe(config);
  });

  test("createWorker delegates config and processor to createSwarmWorker", async () => {
    const config: WorkerConfig = {
      queueName: "compat-queue",
      concurrency: 2,
    };
    const processor = async () => ({ success: true, data: "ok" });

    const worker = await createWorker(config, processor);

    expect(createSwarmWorkerCalls).toHaveLength(1);
    expect(createSwarmWorkerCalls[0].config).toBe(config);

    const job = { data: { type: "test", payload: null } } as unknown as BullJob<JobData>;
    await expect(createSwarmWorkerCalls[0].processor(job)).resolves.toEqual({
      success: true,
      data: "ok",
    });

    await worker.start();
    await worker.stop();
    await worker.close();
    expect(workerCalls).toEqual(["start", "pause", "close"]);
  });
});

describe("result helpers", () => {
  test("success returns a success JobResult with data and metadata", () => {
    expect(success({ value: 42 }, { source: "test" })).toEqual({
      success: true,
      data: { value: 42 },
      metadata: { source: "test" },
    });
  });

  test("success omits optional fields when no arguments are given", () => {
    expect(success(undefined)).toEqual({
      success: true,
      data: undefined,
      metadata: undefined,
    });
  });

  test("failure returns a failure JobResult with error and metadata", () => {
    expect(failure("boom", { attempt: 2 })).toEqual({
      success: false,
      error: "boom",
      metadata: { attempt: 2 },
    });
  });
});
