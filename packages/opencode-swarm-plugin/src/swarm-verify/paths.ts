/**
 * Swarm Verify — path containment
 *
 * Every gate resolves the project root to a real directory and rejects paths
 * that escape it. Verification fails closed when no boundary can be resolved.
 */
import { resolve, sep, dirname, join, isAbsolute } from "node:path";
import { existsSync, realpathSync, statSync } from "node:fs";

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

/**
 * Resolve the project root verification is allowed to touch.
 *
 * The session working directory (`baseDir`, default `process.cwd()`) is the
 * containment boundary. A caller-supplied path may only NARROW the boundary to
 * a descendant directory; it can never widen it (e.g. "/" or another repo).
 * Returns null when the boundary or the request is not a real directory, or
 * when the request escapes the boundary.
 */
export function resolveVerificationRoot(
  requestedPath?: string,
  baseDir: string = process.cwd(),
): string | null {
  const base = resolveCanonicalProjectRoot(baseDir);
  if (!base) return null;
  if (typeof requestedPath !== "string" || requestedPath.trim().length === 0) return base;
  const requested = resolveCanonicalProjectRoot(requestedPath.trim());
  if (!requested) return null;
  if (requested !== base && !requested.startsWith(base + sep)) return null;
  return requested;
}

/**
 * Resolve a relative file path against the project root, rejecting paths that
 * escape the root (absolute, traversal, or symlink escapes). Returns the
 * absolute, real path or null when the path is unsafe.
 */
export function safeResolveWithinProject(projectPath: string, relativePath: string): string | null {
  if (typeof relativePath !== "string" || relativePath.trim().length === 0) return null;
  const trimmed = relativePath.trim();
  if (isAbsolute(trimmed)) return null;
  const base = resolveCanonicalProjectRoot(projectPath);
  if (!base) return null;
  const abs = resolve(base, trimmed);
  if (abs !== base && !abs.startsWith(base + sep)) return null;
  // Symlink escape check (best-effort; non-existent files keep lexical result).
  try {
    const real = realpathSync(abs);
    if (real !== base && !real.startsWith(base + sep)) return null;
  } catch {
    // File may not exist yet - lexical containment above is sufficient.
  }
  return abs;
}

/**
 * Find the nearest directory containing a tsconfig.json for a given file,
 * walking up from the file's directory but never above the project root.
 */
export function findNearestTsconfigDir(projectPath: string, relativeFile: string): string | null {
  const abs = safeResolveWithinProject(projectPath, relativeFile);
  if (!abs) return null;
  const base = resolveCanonicalProjectRoot(projectPath);
  if (!base) return null;
  let dir = dirname(abs);
  while (true) {
    if (existsSync(join(dir, "tsconfig.json"))) return dir;
    if (dir === base) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    if (!parent.startsWith(base)) break;
    if (parent === base) {
      // Check project root itself before stopping.
      dir = parent;
      if (existsSync(join(dir, "tsconfig.json"))) return dir;
      break;
    }
    dir = parent;
  }
  // Final check at project root.
  if (existsSync(join(base, "tsconfig.json"))) return base;
  return null;
}
