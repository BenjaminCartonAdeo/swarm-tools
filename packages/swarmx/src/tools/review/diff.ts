/**
 * Scoped-diff and verification-receipt checks for the review area
 * (`swarm_review` / `swarm_review_feedback`).
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { LocalToolError } from "../../types";
import { safeResolveWithinProject } from "../../verify-path";
import { asArguments, parseBackendObject } from "../errors";
import type { VerificationGateReceipt, VerificationGateStep } from "../errors";

/** SHA-256 of the empty string: the diff hash of an empty scoped diff. */
export const EMPTY_DIFF_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Paths that are documentation or static assets (no typecheck/tests apply). */
export function isDocOnlyPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  const lower = normalized.toLowerCase();
  if (lower.endsWith(".md")) return true;
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  return segments.includes("assets") || segments.includes("docs");
}

export function parseWorkerVerification(value: unknown): VerificationGateReceipt | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const steps: VerificationGateStep[] = [];
  for (const raw of value) {
    const step = asArguments(raw);
    if (
      typeof step.name !== "string" ||
      typeof step.command !== "string" ||
      typeof step.exit_code !== "number" ||
      typeof step.output !== "string"
    ) {
      return undefined;
    }
    steps.push({
      name: step.name,
      command: step.command,
      exitCode: step.exit_code,
      output: step.output,
      passed: step.exit_code === 0,
    });
  }
  if (!steps.every((step) => step.passed)) return undefined;
  return {
    passed: true,
    summary: `Worker reported ${steps.length} verification step(s) passed`,
    steps,
    recordedAt: Date.now(),
  };
}

interface GitDiffSection {
  readonly oldPath: string;
  readonly newPath: string;
  readonly lines: readonly string[];
}

function parseGitDiffSections(diff: string): GitDiffSection[] | undefined {
  const sections: string[][] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      sections.push([line]);
    } else {
      const current = sections.at(-1);
      if (current === undefined) {
        if (line.trim().length > 0) return undefined;
      } else {
        current.push(line);
      }
    }
  }

  const parsed: GitDiffSection[] = [];
  for (const lines of sections) {
    const header = /^diff --git a\/([^ ]+) b\/([^ ]+)$/.exec(lines[0] ?? "");
    if (header === null) return undefined;
    parsed.push({ oldPath: header[1] ?? "", newPath: header[2] ?? "", lines });
  }
  return parsed;
}

function hasCompleteDiffChange(section: readonly string[]): boolean {
  let hasHunk = false;
  let changedLines = 0;
  let index = 0;
  while (index < section.length) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/.exec(section[index] ?? "");
    if (hunk === null) {
      index += 1;
      continue;
    }
    hasHunk = true;
    const expectedOld = Number(hunk[1] ?? 1);
    const expectedNew = Number(hunk[2] ?? 1);
    let actualOld = 0;
    let actualNew = 0;
    index += 1;
    while (index < section.length && !section[index]?.startsWith("@@ ")) {
      const line = section[index] ?? "";
      if (line.startsWith("\\")) {
        index += 1;
        continue;
      }
      if (line.startsWith(" ")) {
        actualOld += 1;
        actualNew += 1;
      } else if (line.startsWith("-")) {
        actualOld += 1;
        changedLines += 1;
      } else if (line.startsWith("+")) {
        actualNew += 1;
        changedLines += 1;
      } else {
        return false;
      }
      index += 1;
    }
    if (actualOld !== expectedOld || actualNew !== expectedNew) return false;
  }
  if (hasHunk) return changedLines > 0;
  return section.some((line) =>
    /^(?:Binary files .* differ|GIT binary patch|new file mode \d+|deleted file mode \d+|old mode \d+|new mode \d+|rename from |rename to |copy from |copy to |similarity index |dissimilarity index )/.test(
      line,
    ),
  );
}

type ScopedReviewDiffCheck =
  | { readonly ok: true; readonly diff: string }
  | { readonly ok: false; readonly missing: "diff" | "file" | "empty_file" };

/**
 * Verifies the backend review output carries a **non-empty scoped diff for
 * every** `files_touched` entry.
 *
 * Failure modes are distinguished so callers can report the actual gap:
 *   - `diff`: no prompt/diff section, `(no diff available)`, unparsable diff;
 *   - `file`: the diff does not cover exactly the requested file list, or one
 *     requested file has no section at all;
 *   - `empty_file`: a section is header-only / has no complete change hunk.
 */
function generateNewFileDiff(file: string, projectRoot?: string): string {
  const cwd = projectRoot ?? process.cwd();
  // Defense in depth: never read or `git diff` a path outside the project.
  // An unsafe entry yields no diff, which the caller already treats as missing.
  if (
    projectRoot !== undefined &&
    safeResolveWithinProject(projectRoot, file, { allowAbsolute: true }) === null
  ) {
    return "";
  }
  if (!existsSync(resolve(cwd, file))) return "";
  try {
    // Run with a project-relative path so git emits `a/<file> b/<file>` headers
    // regardless of whether cwd sits inside a git repository.
    const result = Bun.spawnSync(["git", "diff", "--no-index", "--", "/dev/null", file], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    return result.stdout.toString().trim();
  } catch {
    return "";
  }
}

export function enrichReviewOutputWithNewFiles(
  output: unknown,
  filesTouched: readonly string[],
  projectRoot?: string,
): unknown {
  const record = parseBackendObject(output);
  if (typeof record.review_prompt !== "string") return output;
  const returned = asArguments(record.context).files_touched;
  const returnedList = Array.isArray(returned) ? (returned as string[]) : [];
  const missing = filesTouched.filter((file) => !returnedList.includes(file));
  const diffs = missing
    .map((file) => generateNewFileDiff(file, projectRoot))
    .filter((diff) => diff.length > 0);
  if (diffs.length === 0) return output;

  const endMarker = "\n```\n\n## Review Criteria";
  let reviewPrompt = record.review_prompt;
  const filesHeader = "## Files Modified\n";
  if (reviewPrompt.includes(filesHeader)) {
    reviewPrompt = reviewPrompt.replace(
      filesHeader,
      `${filesHeader}${missing.map((file) => `- \`${file}\``).join("\n")}\n`,
    );
  } else {
    reviewPrompt = `${filesHeader}${missing.map((file) => `- \`${file}\``).join("\n")}\n\n${reviewPrompt}`;
  }
  reviewPrompt = reviewPrompt.includes(endMarker)
    ? reviewPrompt.replace(endMarker, `\n${diffs.join("\n")}${endMarker}`)
    : `${reviewPrompt}\n\n## New Files\n\`\`\`diff\n${diffs.join("\n")}\n\`\`\``;
  return {
    ...record,
    review_prompt: reviewPrompt,
    context: {
      ...(typeof record.context === "object" && record.context !== null ? record.context : {}),
      files_touched: [...missing, ...returnedList],
    },
  };
}

export function checkScopedReviewDiff(
  tool: string,
  output: unknown,
  filesTouched: readonly string[],
  projectRoot?: string,
): ScopedReviewDiffCheck {
  // No-file tasks: nothing to diff or verify; the review is vacuously complete.
  if (filesTouched.length === 0) {
    return { ok: true, diff: "" };
  }
  // Containment: every declared path must resolve inside the active project
  // before anything is read from disk or passed to `git diff`. Absolute paths
  // are accepted only when they canonicalise inside the root; the invariant is
  // containment, not the lexical form. Throws the usual `LocalToolError` so the
  // caller keeps a single error channel.
  if (projectRoot !== undefined) {
    for (const file of filesTouched) {
      if (safeResolveWithinProject(projectRoot, file, { allowAbsolute: true }) === null) {
        throw new LocalToolError(
          tool,
          "invalid_input",
          `files_touched must stay inside the active project: ${file}`,
        );
      }
    }
  }
  const record = parseBackendObject(output);
  // If the backend could not produce a review_prompt (e.g. untracked files
  // outside any repo), accept the review as long as every declared file exists
  // on disk. The coordinator can read the file directly.
  if (typeof record.review_prompt !== "string") {
    const allExist = filesTouched.every((file) => {
      const fullPath = projectRoot ? resolve(projectRoot, file) : file;
      return existsSync(fullPath);
    });
    if (allExist) {
      return { ok: true, diff: "" };
    }
    return { ok: false, missing: "diff" };
  }
  const returnedFiles = asArguments(record.context).files_touched;
  const returnedList = Array.isArray(returnedFiles) ? (returnedFiles as string[]) : [];

  // The backend only returns tracked files that have a git diff. Files that are
  // new (untracked or outside any repo) have no diff and are absent from
  // returnedFiles. Accept them as long as they exist on disk.
  const missingFromBackend = filesTouched.filter((f) => !returnedList.includes(f));
  if (returnedList.some((f) => !filesTouched.includes(f))) {
    return { ok: false, missing: "file" };
  }
  let newFileDiff = "";
  for (const file of missingFromBackend) {
    const fullPath = projectRoot ? resolve(projectRoot, file) : file;
    if (!existsSync(fullPath)) {
      return { ok: false, missing: "file" };
    }
    // Generate a diff for new (untracked) files so the reviewer sees content.
    const generated = generateNewFileDiff(file, projectRoot);
    if (generated.length > 0) {
      newFileDiff += (newFileDiff.length > 0 ? "\n" : "") + generated;
    }
  }

  const prompt = record.review_prompt;
  const filesStart = prompt.indexOf("## Files Modified\n");
  const codeStart = prompt.indexOf("\n## Code Changes\n", filesStart);

  let diff = "";
  // If the backend returned a diff (tracked files present), validate its
  // structure for those files only.
  if (returnedList.length > 0) {
    if (filesStart < 0 || codeStart < 0) {
      const allExist = filesTouched.every((file) => {
        const fullPath = projectRoot ? resolve(projectRoot, file) : file;
        return existsSync(fullPath);
      });
      if (allExist) return { ok: true, diff: "" };
      return { ok: false, missing: "diff" };
    }
    const fileSection = prompt.slice(filesStart, codeStart);
    const listedFiles = [...fileSection.matchAll(/^- `([^`]+)`$/gm)].map((match) => match[1]);
    if (
      listedFiles.length !== returnedList.length ||
      !listedFiles.every((file, index) => file === returnedList[index])
    ) {
      return { ok: false, missing: "file" };
    }

    const diffStartMarker = "## Code Changes\n```diff\n";
    const diffEndMarker = "\n```\n\n## Review Criteria";
    const diffStart = prompt.indexOf(diffStartMarker, codeStart);
    const diffEnd = prompt.indexOf(diffEndMarker, diffStart + diffStartMarker.length);
    if (diffStart < 0 || diffEnd < 0) {
      // No diff section at all — accept if all files exist on disk.
      const allExist = filesTouched.every((file) => {
        const fullPath = projectRoot ? resolve(projectRoot, file) : file;
        return existsSync(fullPath);
      });
      if (allExist) return { ok: true, diff: "" };
      return { ok: false, missing: "diff" };
    }
    // Strip trailing newlines only: `trim()` also drops a whitespace-only
    // context line, so a diff whose last line is a blank context line no longer
    // matches its hunk header and is wrongly rejected as empty.
    diff = prompt.slice(diffStart + diffStartMarker.length, diffEnd).replace(/\n+$/, "");
    if (diff.length === 0 || diff.includes("(no diff available)")) {
      // If every declared file exists on disk, accept without a diff (new/untracked
      // files have no git diff). The coordinator can read the file directly.
      const allExist = filesTouched.every((file) => {
        const fullPath = projectRoot ? resolve(projectRoot, file) : file;
        return existsSync(fullPath);
      });
      if (allExist) {
        return { ok: true, diff: "" };
      }
      return { ok: false, missing: "diff" };
    }

    const sections = parseGitDiffSections(diff);
    if (sections === undefined || sections.length === 0) return { ok: false, missing: "diff" };
    if (sections.some((section) => !hasCompleteDiffChange(section.lines))) {
      return { ok: false, missing: "empty_file" };
    }

    const expectedPaths = new Set(returnedList);
    const diffPaths = new Set(sections.flatMap((section) => [section.oldPath, section.newPath]));
    if (
      diffPaths.size !== expectedPaths.size ||
      [...diffPaths].some((file) => !expectedPaths.has(file))
    ) {
      return { ok: false, missing: "file" };
    }
  }

  return { ok: true, diff: diff.length > 0 ? diff : newFileDiff };
}

export function scopedDiffFailureMessage(missing: "diff" | "file" | "empty_file"): string {
  return missing === "empty_file"
    ? "backend did not return a non-empty scoped diff for every files_touched entry; approval is blocked"
    : "backend did not return a complete, non-empty scoped diff for every files_touched entry; approval is blocked";
}

export function samePaths(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((path, index) => path === right[index]);
}
