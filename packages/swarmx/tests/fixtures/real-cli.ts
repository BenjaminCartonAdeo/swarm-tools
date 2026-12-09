/**
 * Real `swarm` CLI fixture for contract tests.
 *
 * Creates a throwaway root with an isolated HOME, XDG directories, a git repo
 * and a single global DB (`SWARM_DB_PATH`), then exposes a wrapper script that
 * runs the monorepo's `bin/swarm.ts` under bun. Nothing touches the caller's
 * real config or database.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface RealCli {
  /** Wrapper executable to pass to `RunToolOptions.binary`. */
  readonly binary: string;
  /** Environment overrides for `RunToolOptions.env` (merged over the inherited env). */
  readonly env: Record<string, string>;
  /** Git-initialised repository used as the process cwd (hence the Hive project key). */
  readonly repo: string;
  /** Removes the whole temporary root. */
  cleanup(): Promise<void>;
}

/** Repository root, resolved from this fixture file. */
const REPO_ROOT = dirname(dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url))))));
const SWARM_ENTRY = join(REPO_ROOT, "packages", "opencode-swarm-plugin", "bin", "swarm.ts");

export async function createRealCli(): Promise<RealCli> {
  const root = mkdtempSync(join(tmpdir(), "swarmx-real-cli-"));
  const home = join(root, "home");
  const repo = join(root, "repo");
  const xdg = (name: string) => join(root, "xdg", name);
  for (const dir of [home, repo, xdg("config"), xdg("data"), xdg("cache"), xdg("state")]) {
    mkdirSync(dir, { recursive: true });
  }

  const git = Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
  if (git.exitCode !== 0) {
    throw new Error(`git init failed: ${git.stderr.toString()}`);
  }

  const binary = join(root, "swarm");
  writeFileSync(
    binary,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(SWARM_ENTRY)} "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(binary, 0o755);

  return {
    binary,
    repo,
    env: {
      HOME: home,
      XDG_CONFIG_HOME: xdg("config"),
      XDG_DATA_HOME: xdg("data"),
      XDG_CACHE_HOME: xdg("cache"),
      XDG_STATE_HOME: xdg("state"),
      SWARM_DB_PATH: join(root, "swarm.db"),
    },
    async cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
