/**
 * Bounded conflict retry: fence conflicts and SQLite busy/locked errors retry
 * a few times with linear backoff; anything else propagates immediately.
 */
import { describe, expect, test } from "bun:test";
import { isRetryableConflict, withConflictRetry } from "../src/workunit/commands/reconcile.js";
import { FenceConflictError } from "../src/workunit/store.js";

const noSleep = async (): Promise<void> => {};

describe("isRetryableConflict", () => {
  test("treats FenceConflictError as retryable", () => {
    expect(isRetryableConflict(new FenceConflictError("u1", "PUBLISHING", 1))).toBe(true);
  });

  test("treats SQLITE_BUSY and database is locked as retryable", () => {
    expect(isRetryableConflict(new Error("SQLITE_BUSY: database table is locked"))).toBe(true);
    expect(isRetryableConflict(new Error("database is locked"))).toBe(true);
    expect(isRetryableConflict(Object.assign(new Error("busy"), { code: "SQLITE_BUSY" }))).toBe(true);
    expect(isRetryableConflict("SQLITE_BUSY")).toBe(true);
  });

  test("does not retry unrelated errors or values", () => {
    expect(isRetryableConflict(new Error("boom"))).toBe(false);
    expect(isRetryableConflict(null)).toBe(false);
  });
});

describe("withConflictRetry", () => {
  test("retries a FenceConflictError then returns the success", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const value = await withConflictRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw new FenceConflictError("u1", "PUBLISHING", 1);
        return "ok";
      },
      async (ms) => {
        sleeps.push(ms);
      },
    );
    expect(value).toBe("ok");
    expect(calls).toBe(3);
    expect(sleeps).toEqual([10, 20]);
  });

  test("retries SQLITE_BUSY and database is locked", async () => {
    let calls = 0;
    const value = await withConflictRetry(async () => {
      calls += 1;
      if (calls === 1) throw new Error("SQLITE_BUSY");
      if (calls === 2) throw new Error("database is locked");
      return 42;
    }, noSleep);
    expect(value).toBe(42);
    expect(calls).toBe(3);
  });

  test("rethrows a non-retryable error without another attempt", async () => {
    let calls = 0;
    await expect(
      withConflictRetry(async () => {
        calls += 1;
        throw new Error("boom");
      }, noSleep),
    ).rejects.toThrow("boom");
    expect(calls).toBe(1);
  });

  test("gives up after three attempts", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    await expect(
      withConflictRetry(
        async () => {
          calls += 1;
          throw new FenceConflictError("u1", "PUBLISHING", 1);
        },
        async (ms) => {
          sleeps.push(ms);
        },
      ),
    ).rejects.toBeInstanceOf(FenceConflictError);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([10, 20, 30]);
  });

  test("default linear backoff stays fast", async () => {
    const started = Date.now();
    let calls = 0;
    await expect(
      withConflictRetry(async () => {
        calls += 1;
        throw new Error("SQLITE_BUSY");
      }),
    ).rejects.toThrow("SQLITE_BUSY");
    expect(calls).toBe(3);
    expect(Date.now() - started).toBeLessThan(100);
  });
});
