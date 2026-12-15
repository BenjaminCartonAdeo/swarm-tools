import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Canonical swarm-mail override: tests must never open the global ~/.config/swarm-tools/swarm.db.
process.env.SWARM_DB_PATH = ":memory:";
// Isolate tests from git-tracked memory/eval files.
const isolationRoot = mkdtempSync(join(tmpdir(), "swarmx-tests-"));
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
// The packed-consumer test installs public tarballs in an out-of-workspace dir.
// Default to the public registry unless the environment already pins one, so a
// broken/private ~/.npmrc cannot fail an otherwise hermetic install.
if (process.env.NPM_CONFIG_REGISTRY === undefined && process.env.BUN_CONFIG_REGISTRY === undefined) {
  process.env.NPM_CONFIG_REGISTRY = "https://registry.npmjs.org";
}
