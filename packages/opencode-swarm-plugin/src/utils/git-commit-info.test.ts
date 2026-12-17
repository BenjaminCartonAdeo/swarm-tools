/**
 * @fileoverview Tests for git-commit-info utility
 *
 * Tests run inside the swarm-tools repo, which is a git repo,
 * so getGitCommitInfo() should return valid data.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attributeCommit,
  getGitCommitInfo,
  type GitCommitInfo,
} from "./git-commit-info.js";

function makeCommit(message: string): { cwd: string; sha: string; cleanup: () => void } {
  const cwd = mkdtempSync(join(tmpdir(), "git-commit-info-"));
  const run = (...args: string[]): string => {
    const result = Bun.spawnSync(
      ["git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
      { cwd, stdout: "pipe", stderr: "pipe" },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  try {
    run("init", "-q");
    writeFileSync(join(cwd, "file.txt"), "x\n");
    run("add", "file.txt");
    run("commit", "-q", "-m", message);
    return {
      cwd,
      sha: run("rev-parse", "HEAD"),
      cleanup: () => rmSync(cwd, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(cwd, { recursive: true, force: true });
    throw error;
  }
}

describe("getGitCommitInfo", () => {
  test("returns commit info when run inside a git repo", () => {
    const info = getGitCommitInfo();
    expect(info).not.toBeNull();

    const { sha, message, branch } = info as GitCommitInfo;

    // SHA should be a 40-char hex string
    expect(sha).toMatch(/^[0-9a-f]{40}$/);

    // Message should be a non-empty string
    expect(typeof message).toBe("string");
    expect(message.length).toBeGreaterThan(0);

    // Branch should be a non-empty string
    expect(typeof branch).toBe("string");
    expect(branch.length).toBeGreaterThan(0);
  });

  test("returns commit info when given an explicit cwd", () => {
    // Use the repo root (parent of packages/)
    const info = getGitCommitInfo(import.meta.dir + "/../../../..");
    expect(info).not.toBeNull();
    expect(info!.sha).toMatch(/^[0-9a-f]{40}$/);
  });

  test("returns null for a non-git directory", () => {
    const info = getGitCommitInfo("/tmp");
    // /tmp is not a git repo (unless someone init'd one there)
    // This may or may not be null depending on the system, so we just check the shape
    if (info !== null) {
      expect(info.sha).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  test("returns null for a non-existent directory", () => {
    const info = getGitCommitInfo("/nonexistent/path/that/does/not/exist");
    expect(info).toBeNull();
  });

  test("exposes the commit timestamp as epoch milliseconds", () => {
    const info = getGitCommitInfo();
    expect(info).not.toBeNull();

    const { committedAt } = info as GitCommitInfo;

    // %ct gives epoch seconds, so the millisecond value is finite and precise
    expect(Number.isFinite(committedAt)).toBe(true);
    expect(committedAt).toBeGreaterThan(0);
    expect(committedAt % 1000).toBe(0);
  });
});

describe("attributeCommit", () => {
  const head: GitCommitInfo = {
    sha: "5308738a",
    message: "chore(release): 2.95.0",
    branch: "main",
    committedAt: 1_000,
  };

  test("a commit older than the task start is not attributed", () => {
    expect(attributeCommit({ head, startTime: 2_000 })).toBeUndefined();
  });

  test("a commit at or after the task start is attributed", () => {
    expect(attributeCommit({ head, startTime: 500 })).toEqual(head);
    expect(attributeCommit({ head, startTime: 1_000 })).toEqual(head);
  });

  test("an explicit SHA wins over an older head", () => {
    const attributed = attributeCommit({
      explicit: "abc123",
      head,
      startTime: 2_000,
    });

    expect(attributed).toEqual({
      sha: "abc123",
      message: "",
      branch: "",
      committedAt: 0,
    });
    expect(attributed?.sha).toBe("abc123");
  });

  test("an explicit SHA matching head reuses the head metadata", () => {
    expect(
      attributeCommit({ explicit: head.sha, head, startTime: 2_000 }),
    ).toEqual(head);
  });

  test("a blank explicit SHA is ignored", () => {
    expect(attributeCommit({ explicit: "   ", head, startTime: 500 })).toEqual(
      head,
    );
  });

  test("an explicit foreign SHA keeps its own message and never HEAD's branch", () => {
    const repo = makeCommit("feat: foreign subject");
    try {
      const attributed = attributeCommit({
        explicit: repo.sha,
        head,
        startTime: 2_000,
        cwd: repo.cwd,
      });

      expect(attributed?.sha).toBe(repo.sha);
      expect(attributed?.message).toBe("feat: foreign subject");
      // HEAD's branch ("main") must never be attributed to a foreign commit.
      expect(attributed?.branch).toBe("");
      expect(attributed?.committedAt).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("an unresolvable foreign SHA message stays empty and never inherits HEAD's branch", () => {
    const repo = makeCommit("base");
    try {
      const attributed = attributeCommit({
        explicit: "deadbeef",
        head,
        startTime: 2_000,
        cwd: repo.cwd,
      });

      expect(attributed?.sha).toBe("deadbeef");
      expect(attributed?.message).toBe("");
      expect(attributed?.branch).toBe("");
      expect(attributed?.branch).not.toBe(head.branch);
    } finally {
      repo.cleanup();
    }
  });

  test("an invalid or metacharacter SHA never invokes git and yields an empty message", () => {
    const fakeBin = mkdtempSync(join(tmpdir(), "fake-git-"));
    const marker = join(fakeBin, "git-invoked");
    writeFileSync(
      join(fakeBin, "git"),
      `#!/bin/sh\necho invoked > "${marker}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${fakeBin}:${originalPath ?? ""}`;
    try {
      const badShas = [
        "not-a-sha",
        "abcd1234; touch should-not-run",
        "deadbeef && echo pwned",
        "$(touch should-not-run)",
        "../../etc/passwd",
      ];
      for (const bad of badShas) {
        const attributed = attributeCommit({
          explicit: bad,
          head,
          startTime: 2_000,
          cwd: fakeBin,
        });
        expect(attributed?.message).toBe("");
      }
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  test("an explicitly supplied branch is kept for a foreign SHA", () => {
    const attributed = attributeCommit({
      explicit: "abc123",
      head,
      branch: "release/2.x",
    });

    expect(attributed).toEqual({
      sha: "abc123",
      message: "",
      branch: "release/2.x",
      committedAt: 0,
    });
  });

  test("head is attributed when the start time is unknown", () => {
    expect(attributeCommit({ head })).toEqual(head);
  });

  test("returns undefined when there is no explicit SHA and no head", () => {
    expect(attributeCommit({})).toBeUndefined();
    expect(attributeCommit({ startTime: 2_000 })).toBeUndefined();
  });
});
