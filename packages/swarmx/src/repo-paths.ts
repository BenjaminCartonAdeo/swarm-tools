/**
 * Repo-relative path validation shared by the swarmx tool catalogue.
 *
 * Extracted from `tools/runtime.ts` to keep that module under the layout
 * budget. Dependency rule: imports `./types` only (never `catalog.ts`), so the
 * module graph stays acyclic.
 */
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, sep } from "node:path";

import { LocalToolError } from "./types";

export function isWithinProject(root: string, target: string): boolean {
  const relativePath = relative(root, target);
  return (
    relativePath.length > 0 &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${sep}`) &&
    !isAbsolute(relativePath)
  );
}

const FILE_PATHSPEC_CHARACTERS = ["*", "?", "[", "]", ":", "!", "^"] as const;

export function isWellFormedFileEntry(entry: unknown): entry is string {
  return typeof entry === "string" && entry.trim().length > 0 && entry === entry.trim();
}

export function normalizeRepoFilePath(entry: string): string {
  return entry.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
}

export function isPortableRepoRelativePath(file: string, segments: readonly string[]): boolean {
  return (
    file.length > 0 &&
    !file.startsWith("/") &&
    !/^[a-z]:/i.test(file) &&
    !/[\u0000-\u001f\u007f]/.test(file) &&
    /^[A-Za-z0-9._/@+-]+$/.test(file) &&
    !FILE_PATHSPEC_CHARACTERS.some((character) => file.includes(character)) &&
    !segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")
  );
}

function isEnoentError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isAllowedMissingParent(projectRoot: string, parent: string | undefined): boolean {
  if (parent === undefined) return false;
  return parent === projectRoot || isWithinProject(projectRoot, parent);
}

export async function resolveMissingFileEntry(
  tool: string,
  projectRoot: string,
  targetPath: string,
  segments: readonly string[],
  error: unknown,
): Promise<string> {
  const directoryEntry = await lstat(targetPath).catch(() => undefined); // swarmx: intentional-swallow absence is the expected probe result
  if (directoryEntry !== undefined || !isEnoentError(error)) {
    throw new LocalToolError(
      tool,
      "invalid_input",
      "files_touched must not resolve through symlinks or outside the active project",
    );
  }
  const parent = await realpath(dirname(targetPath)).catch(() => undefined); // swarmx: intentional-swallow absence is the expected probe result
  if (!isAllowedMissingParent(projectRoot, parent)) {
    throw new LocalToolError(tool, "not_found", "files_touched entries must stay inside the active project");
  }
  return segments.join("/");
}
