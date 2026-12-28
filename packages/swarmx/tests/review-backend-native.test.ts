/**
 * Native review backend fallback: in-process diff prompt from a real git repo
 * and fallback when the legacy CLI backend fails for a WorkUnit runtime.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  backendReviewOutput,
  localDiff,
  nativeReviewOutput,
  type GitRunner,
} from "../src/tools/review/backend";
import type { SwarmxRuntime } from "../src/types";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

function tempRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "swarmx-review-"));
  dirs.push(root);
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/modified.ts"), "export const value = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "initial");
  writeFileSync(join(root, "src/modified.ts"), "export const value = 2;\n");
  writeFileSync(join(root, "src/untracked.ts"), "export const fresh = true;\n");
  return root;
}

describe("localDiff / nativeReviewOutput", () => {
  test("includes modified and untracked files in the review prompt", () => {
    const root = tempRepo();

    expect(localDiff("src/modified.ts", root)).toContain("+export const value = 2;");
    expect(localDiff("src/untracked.ts", root)).toContain("+export const fresh = true;");
    expect(localDiff("src/missing.ts", root)).toBe("");

    const output = nativeReviewOutput(["src/modified.ts", "src/untracked.ts"], root);
    const prompt = String(output.review_prompt);
    expect(prompt).toContain("src/modified.ts");
    expect(prompt).toContain("src/untracked.ts");
    expect(prompt).toContain("+export const value = 2;");
    expect(prompt).toContain("+export const fresh = true;");
    expect(output.context).toEqual({
      files_touched: ["src/modified.ts", "src/untracked.ts"],
    });
  });

  test("uses an injectable git runner", () => {
    const root = tempRepo();
    const calls: string[][] = [];
    const runner: GitRunner = (args) => {
      calls.push([...args]);
      if (args[0] === "diff" && args[1] === "HEAD") return { status: 1, stdout: "ignored" };
      return { status: 0, stdout: " untracked diff \n" };
    };

    expect(localDiff("src/modified.ts", root, runner)).toBe("untracked diff");
    expect(calls).toEqual([
      ["diff", "HEAD", "--", "src/modified.ts"],
      ["diff", "--no-index", "--", "/dev/null", "src/modified.ts"],
    ]);
  });
});

describe("backendReviewOutput", () => {
  test("falls back to the native prompt when the CLI backend fails and a WorkUnit is wired", async () => {
    const root = tempRepo();
    const runtime = {
      workUnit: {},
      runTool: async () => {
        throw new Error("swarm CLI missing");
      },
    } as unknown as SwarmxRuntime;
    const files = ["src/modified.ts", "src/untracked.ts"];

    const output = (await backendReviewOutput(
      runtime,
      "swarm_review",
      { files_touched: files },
      "ses-review",
      files,
      root,
    )) as { review_prompt: string; context: { files_touched: string[] } };

    expect(output.review_prompt).toContain("+export const value = 2;");
    expect(output.review_prompt).toContain("+export const fresh = true;");
    expect(output.context.files_touched).toEqual(files);
  });

  test("rethrows the backend failure when no WorkUnit is wired", async () => {
    const runtime = {
      runTool: async () => {
        throw new Error("swarm CLI missing");
      },
    } as unknown as SwarmxRuntime;
    await expect(
      backendReviewOutput(
        runtime,
        "swarm_review",
        { files_touched: ["a.ts"] },
        "ses-review",
        ["a.ts"],
        "/tmp",
      ),
    ).rejects.toThrow("swarm CLI missing");
  });

  test("skips the backend for no-file tasks", async () => {
    let called = false;
    const runtime = {
      workUnit: {},
      runTool: async () => {
        called = true;
        return {};
      },
    } as unknown as SwarmxRuntime;
    const output = (await backendReviewOutput(
      runtime,
      "swarm_review",
      { files_touched: [] },
      "ses-review",
      [],
      "/tmp",
    )) as { review_prompt: string; context: { files_touched: string[] } };

    expect(called).toBe(false);
    expect(output.context.files_touched).toEqual([]);
    expect(output.review_prompt).toContain("## Review Criteria");
  });
});
