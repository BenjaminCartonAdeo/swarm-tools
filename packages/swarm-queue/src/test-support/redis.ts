/**
 * Redis availability probe for tests.
 *
 * The queue suites need a real Redis. CI provides one as a service; a local
 * developer may or may not have one running. Rather than letting ioredis burn
 * 60 s per test on retries, probe once up front with a hard budget and let the
 * suites skip themselves with an explicit reason.
 */

import Redis from "ioredis";

export const redisHost = process.env.REDIS_HOST || "localhost";
export const redisPort = Number.parseInt(process.env.REDIS_PORT || "6379", 10);

/**
 * Probe Redis with a bounded budget.
 *
 * Returns true only when a PING gets a PONG within `timeoutMs`.
 * Never throws and never leaves a connection open.
 */
export async function isRedisAvailable(
  timeoutMs = 500,
  host = redisHost,
  port = redisPort,
): Promise<boolean> {
  const connection = new Redis({
    host,
    port,
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: timeoutMs,
    retryStrategy: () => null,
  });

  // ioredis emits connection errors on the instance; without a listener they
  // surface as unhandled error events.
  connection.on("error", () => {});

  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const ping = (async () => {
      await connection.connect();
      return (await connection.ping()) === "PONG";
    })().catch(() => false);

    const deadline = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });

    return await Promise.race([ping, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
    connection.disconnect();
  }
}
