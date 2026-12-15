/**
 * The scoped review diff must survive a trailing blank context line.
 *
 * A markdown file edited at its end produces a hunk whose last line is a
 * whitespace-only context line. Trimming the prompt removed it, the hunk no
 * longer matched its own header, and the review was rejected as `empty_file`
 * forever (docs cell in run 8, README alone).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkScopedReviewDiff } from "../src/tools/review/diff";

const roots: string[] = [];

function project(file: string): string {
  const dir = mkdtempSync(join(tmpdir(), "swarmx-scoped-diff-"));
  roots.push(dir);
  writeFileSync(join(dir, file), "line1\n\nline3\n");
  return dir;
}

function promptFor(diff: string): string {
  return [
    "# Code Review: docs",
    "",
    "## Files Modified",
    "- `README.md`",
    "",
    "## Code Changes",
    "```diff",
    diff,
    "```",
    "",
    "## Review Criteria",
    "",
  ].join("\n");
}

const HEADS = ["diff --git a/README.md b/README.md", "--- a/README.md", "+++ b/README.md"];

describe("checkScopedReviewDiff", () => {
  test("accepts a diff whose last line is a blank context line", () => {
    const root = project("README.md");
    // old 3 / new 4: line1, blank context, added line3, trailing blank context.
    const diff = [...HEADS, "@@ -1,3 +1,4 @@", " line1", " ", "+line3", " "].join("\n");

    const check = checkScopedReviewDiff(
      "swarm_review",
      { review_prompt: promptFor(diff), context: { files_touched: ["README.md"] } },
      ["README.md"],
      root,
    );

    expect(check.ok).toBe(true);
  });

  test("still refuses a diff whose hunks do not match their header", () => {
    const root = project("README.md");
    // The trailing context line is gone but the header still claims it.
    const diff = [...HEADS, "@@ -1,3 +1,4 @@", " line1", " ", "+line3"].join("\n");

    const check = checkScopedReviewDiff(
      "swarm_review",
      { review_prompt: promptFor(diff), context: { files_touched: ["README.md"] } },
      ["README.md"],
      root,
    );

    expect(check).toMatchObject({ ok: false, missing: "empty_file" });
  });
});
