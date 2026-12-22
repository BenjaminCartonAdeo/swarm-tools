import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildReviewDiff, resolveReviewProjectKey } from "./context";

const repos: string[] = [];

afterEach(() => {
  for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createRepo(): { dir: string; run: (...args: string[]) => void } {
  const dir = mkdtempSync(join(tmpdir(), "swarm-review-diff-"));
  repos.push(dir);
  const run = (...args: string[]): void => {
    const result = Bun.spawnSync(
      ["git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  };
  run("init", "-q");
  return { dir, run };
}

function commit(dir: string, run: (...args: string[]) => void, file: string, text: string, message: string): void {
  writeFileSync(join(dir, file), text);
  run("add", file);
  run("commit", "-q", "-m", message);
}

describe("resolveReviewProjectKey", () => {
  test("an explicit project key wins and is trimmed", () => {
    expect(resolveReviewProjectKey("  /tmp/adeo-project  ")).toBe("/tmp/adeo-project");
  });
});

describe("buildReviewDiff", () => {
  test("returns the diff of the last commit that touched a file, not HEAD~1", async () => {
    const { dir, run } = createRepo();
    commit(dir, run, "a.txt", "v1\n", "a: v1");
    commit(dir, run, "a.txt", "v2\n", "a: v2");
    // A later commit to another file is what `HEAD~1` would have compared against.
    commit(dir, run, "b.txt", "b\n", "b");

    const diff = await buildReviewDiff(dir, ["a.txt"]);

    expect(diff).toContain("diff --git a/a.txt b/a.txt");
    expect(diff).toContain("+v2");
  });

  test("an uncommitted change is preferred over the older commit", async () => {
    const { dir, run } = createRepo();
    commit(dir, run, "a.txt", "old\n", "a: old");
    writeFileSync(join(dir, "a.txt"), "new\n");

    const diff = await buildReviewDiff(dir, ["a.txt"]);

    expect(diff).toContain("+new");
    expect(diff).not.toContain("+old");
  });

  test("an untracked file renders as a proper new-file patch", async () => {
    const { dir } = createRepo();
    writeFileSync(join(dir, "fresh.md"), "# Fresh\n");

    const diff = await buildReviewDiff(dir, ["fresh.md"]);

    expect(diff).toContain("diff --git a/fresh.md b/fresh.md");
    expect(diff).toContain("new file mode");
    expect(diff).toContain("+# Fresh");
    expect(diff).not.toContain("a/dev/null");
  });

  test("keeps a trailing blank context line intact", async () => {
    const { dir, run } = createRepo();
    commit(dir, run, "a.md", "a\nb\n\n", "a: b");
    // Insert before the final blank line: the last hunk then ends on a
    // whitespace-only context line.
    writeFileSync(join(dir, "a.md"), "a\nx\nb\n\n");
    run("add", "a.md");
    run("commit", "-q", "-m", "a: x");

    const diff = await buildReviewDiff(dir, ["a.md"]);

    expect(diff.endsWith("\n ")).toBe(true);
  });

  test("no touched files yields no diff", async () => {
    const { dir } = createRepo();
    expect(await buildReviewDiff(dir, [])).toBe("");
  });
});
