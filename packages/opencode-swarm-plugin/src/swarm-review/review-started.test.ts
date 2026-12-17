/**
 * `review_started` events are emitted at most once per
 * (epic_id, bead_id, attempt). Internal re-checks (same attempt) must not
 * duplicate the event; a real retry (new attempt) emits again.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { clearAdapterCache, getSwarmMailDatabaseAdapter } from "swarm-mail";

import { clearAllAttempts } from "./gate";
import { swarm_review, swarm_review_feedback } from "./tools";

const mockContext = {
  sessionID: "dedupe-session",
  messageID: "dedupe-message",
  agent: "coordinator",
  abort: new AbortController().signal,
};

describe("swarm_review review_started dedupe", () => {
  let dir: string;
  let previousDbPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "swarm-review-started-"));
    previousDbPath = process.env.SWARM_DB_PATH;
    process.env.SWARM_DB_PATH = join(dir, "swarm.db");
    clearAdapterCache();
    clearAllAttempts();
  });

  afterEach(() => {
    clearAllAttempts();
    clearAdapterCache();
    if (previousDbPath === undefined) delete process.env.SWARM_DB_PATH;
    else process.env.SWARM_DB_PATH = previousDbPath;
    rmSync(dir, { recursive: true, force: true });
  });

  async function reviewStartedAttempts(epicId: string, beadId: string): Promise<number[]> {
    const db = await getSwarmMailDatabaseAdapter();
    const result = await db.query<{ attempt: number }>(
      `SELECT json_extract(data, '$.attempt') AS attempt
       FROM events
       WHERE type = 'review_started'
         AND json_extract(data, '$.epic_id') = ?
         AND json_extract(data, '$.bead_id') = ?
       ORDER BY id`,
      [epicId, beadId],
    );
    return result.rows.map((row) => Number(row.attempt));
  }

  test("duplicate internal re-checks emit one review_started per attempt; retry emits a new attempt", async () => {
    const project = join(dir, "project");
    mkdirSync(project, { recursive: true });
    const reviewArgs = {
      project_key: project,
      epic_id: "epic-1",
      task_id: "cell-1",
      files_touched: [] as string[],
    };

    // Genuine review then an internal re-check for the same attempt.
    await swarm_review.execute(reviewArgs, mockContext);
    await swarm_review.execute(reviewArgs, mockContext);
    expect(await reviewStartedAttempts("epic-1", "cell-1")).toEqual([1]);

    // Rejection advances the attempt; the retry review emits attempt 2.
    const rejection = JSON.parse(
      await swarm_review_feedback.execute(
        {
          project_key: project,
          task_id: "cell-1",
          worker_id: "worker",
          status: "needs_changes",
          issues: JSON.stringify([{ file: "a.ts", line: 1, issue: "fix" }]),
        },
        mockContext,
      ),
    );
    expect(rejection.success).toBe(true);
    expect(rejection.attempt).toBe(1);

    await swarm_review.execute(reviewArgs, mockContext);
    await swarm_review.execute(reviewArgs, mockContext);
    expect(await reviewStartedAttempts("epic-1", "cell-1")).toEqual([1, 2]);
  });
});
