/**
 * Test preload script - runs before each test file
 * Clears module mocks to prevent pollution between test files
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "bun:test";

// Isolate tests from git-tracked memory/eval files.
const isolationRoot = mkdtempSync(join(tmpdir(), "opencode-swarm-plugin-tests-"));
const hiveDir = join(isolationRoot, ".hive");
mkdirSync(hiveDir, { recursive: true });
process.env.SWARM_HIVE_DIR ??= hiveDir;
process.env.SWARM_EVAL_HISTORY_PATH ??= join(
  isolationRoot,
  ".opencode",
  "eval-history.jsonl",
);
process.on("exit", () => {
  rmSync(isolationRoot, { recursive: true, force: true });
});

// Clear any existing mocks before running tests
mock.restore();
