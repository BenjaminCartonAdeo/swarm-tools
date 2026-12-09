import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

import {
  getHiveWorkingDirectory,
  hive_create,
  hive_sync,
  setHiveWorkingDirectory,
} from "./hive";

/** `hive_create`/`hive_sync` never touch the plugin context in these paths. */
const ctx = {} as never;

const originalDirectory = getHiveWorkingDirectory();
const roots: string[] = [];

function git(cwd: string, command: string): string {
  return execSync(`git ${command}`, { cwd, encoding: "utf-8" });
}

/**
 * Local repo + bare remote + a `pre-push` hook that records every push.
 * The hook is the runner-level assertion: a `push: false` sync must leave the
 * marker absent, the default must create it.
 */
function createRepo(): { local: string; remote: string; marker: string } {
  const root = mkdtempSync(join(tmpdir(), "hive-sync-push-"));
  roots.push(root);
  const local = join(root, "local");
  const remote = join(root, "remote.git");
  const marker = join(root, "pushed.txt");
  mkdirSync(local, { recursive: true });
  mkdirSync(remote, { recursive: true });

  git(remote, "init --bare");
  git(local, "init -b main");
  git(local, 'config user.email "test@example.com"');
  git(local, 'config user.name "Test User"');
  git(local, `remote add origin "${remote}"`);

  mkdirSync(join(local, ".hive"), { recursive: true });
  writeFileSync(join(local, ".hive", "issues.jsonl"), "");
  writeFileSync(join(local, ".gitignore"), ".opencode/\n");
  git(local, "add .");
  git(local, 'commit -m "initial commit"');
  git(local, "push -u origin main");

  const hook = join(local, ".git", "hooks", "pre-push");
  writeFileSync(hook, `#!/bin/sh\necho pushed >> "${marker}"\nexit 0\n`);
  chmodSync(hook, 0o755);

  return { local, remote, marker };
}

afterEach(() => {
  setHiveWorkingDirectory(originalDirectory);
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("hive_sync push flag", () => {
  it("push: false commits .hive but never runs git push", async () => {
    const { local, marker } = createRepo();
    setHiveWorkingDirectory(local);

    await hive_create.execute({ title: "No-push cell", type: "task" }, ctx);

    const result = await hive_sync.execute({ auto_pull: false, push: false }, ctx);

    expect(result).toContain("successfully");
    expect(existsSync(marker)).toBe(false);
    // The local sync still happened: commit exists and the tree is clean.
    expect(git(local, "log --oneline")).toContain("chore: sync hive");
    expect(git(local, "status --porcelain .hive/").trim()).toBe("");
  });

  it("defaults to pushing when push is omitted", async () => {
    const { local, marker } = createRepo();
    setHiveWorkingDirectory(local);

    await hive_create.execute({ title: "Pushed cell", type: "task" }, ctx);

    const result = await hive_sync.execute({ auto_pull: false }, ctx);

    expect(result).toContain("pushed successfully");
    expect(existsSync(marker)).toBe(true);
  });
});
