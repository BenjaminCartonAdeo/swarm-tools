/**
 * Filesystem containment helpers shared by swarmx verification paths.
 *
 * Ported from `opencode-swarm-plugin/src/swarm-verify.ts` so the V2 plugin
 * enforces the same boundary: verification may only touch paths that resolve
 * inside a real project directory. `..` segments, absolute paths and symlinks
 * pointing outside the root are rejected instead of being executed.
 */
import { isAbsolute, resolve, sep } from "node:path";
import { realpathSync, statSync } from "node:fs";

/**
 * Resolve and validate a canonical project root.
 *
 * Returns the real (symlink-resolved) path to an existing directory, or null
 * when no root was supplied, it does not exist, or it is not a directory.
 * Verification must fail closed when this returns null: without a real
 * directory there is no containment boundary.
 */
export function resolveCanonicalProjectRoot(projectPath?: string): string | null {
  if (typeof projectPath !== "string" || projectPath.trim().length === 0) return null;
  try {
    const real = realpathSync(projectPath.trim());
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export interface SafeResolveOptions {
  /**
   * Accept absolute paths that canonicalise to a location inside the project
   * root. Defaults to false, matching the reference implementation which only
   * accepts project-relative paths.
   *
   * Verification callers opt in because `files_touched` values can legitimately
   * be absolute inside the project (resolved evidence, editor output). The
   * invariant they rely on is containment, not the lexical form of the path.
   */
  readonly allowAbsolute?: boolean;
}

/**
 * Resolve a file path against the project root, rejecting paths that escape the
 * root (absolute when not allowed, traversal, or symlink escapes).
 *
 * Returns the absolute (lexical, canonical-root-based) path or null when the
 * path is unsafe. Non-existent files keep the lexical result: containment has
 * already been checked and a missing file cannot leak content.
 */
export function safeResolveWithinProject(
  projectPath: string,
  relativePath: string,
  options: SafeResolveOptions = {},
): string | null {
  if (typeof relativePath !== "string" || relativePath.trim().length === 0) return null;
  const trimmed = relativePath.trim();
  const base = resolveCanonicalProjectRoot(projectPath);
  if (!base) return null;
  if (isAbsolute(trimmed) && options.allowAbsolute !== true) return null;
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(base, trimmed);
  if (abs !== base && !abs.startsWith(base + sep)) return null;
  // Symlink escape check (best-effort; non-existent files keep lexical result).
  try {
    const real = realpathSync(abs);
    if (real !== base && !real.startsWith(base + sep)) return null;
  } catch {
    // File may not exist yet - lexical containment above is sufficient. swarmx: intentional-swallow lexical containment
  }
  return abs;
}
