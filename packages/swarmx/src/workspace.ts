/**
 * Workspace identity: one identity per git repository, never per session
 * directory.
 *
 * The plan (§3.1) settles the ambiguity that produced false identity conflicts:
 * a session may run in a linked worktree, a subdirectory or the parent
 * checkout, and all of them belong to the same clone. `git-common-dir` is the
 * identity; every filesystem path is only a location.
 *
 * Resolution is cached per session and refreshed when the session moves (its
 * directory changes), bounded to {@link DEFAULT_GIT_TIMEOUT_MS} per git call,
 * with a filesystem fallback for fixtures and sandboxes where git is absent.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { DatabaseAdapter } from "swarm-mail";

/** Per-git-call deadline; a hung git must never block a tool call. */
export const DEFAULT_GIT_TIMEOUT_MS = 2_000;

/** One repository identity plus the locations it was observed at. */
export interface WorkspaceIdentity {
  /** `sha256(realpath(gitCommonDir)).slice(0, 16)`; shared by every worktree of a clone. */
  readonly repoIdentity: string;
  /** `git rev-parse --show-toplevel`: the current worktree root (review scope). */
  readonly repoRoot: string;
  /** Primary checkout derived from the common dir (or the bare repo itself). */
  readonly workspaceRoot: string;
  /** OpenCode project id: diagnostic label only, never an identity. */
  readonly hostProjectID?: string;
  /** `git remote get-url origin`: human-readable label. */
  readonly origin?: string;
  /** How the identity was resolved; `filesystem` means git was unavailable. */
  readonly source: "git" | "filesystem";
  /** True when the current location is the primary checkout. */
  readonly isPrimary: boolean;
  /** Worktree directory name when this is a linked worktree. */
  readonly worktreeName?: string;
}

/** Inputs of a single identity resolution. */
export interface ResolveWorkspaceIdentityOptions {
  /** Session directory (or any directory inside the repository). */
  readonly directory: string;
  /** OpenCode project id, kept for diagnostics. */
  readonly hostProjectID?: string;
  /** Per-git-call deadline. */
  readonly timeoutMs?: number;
}

/** One row of `swarmx_workspace_paths`. */
export interface WorkspacePathRow {
  readonly path: string;
  readonly repoIdentity: string;
  readonly worktreeName: string | null;
  readonly isPrimary: boolean;
  readonly lastSeenAt: number;
}

/**
 * Derives the primary checkout from a git common dir.
 *
 * - `/repo/.git` → `/repo`
 * - `/repo/.git/worktrees/x` → `/repo` (a `.git` file may point there)
 * - bare repo (`/srv/repo.git`) → itself
 */
export function deriveWorkspaceRoot(commonDir: string): string {
  const normalized = stripTrailingSeparators(commonDir);
  const worktreesMarker = `${join(".git", "worktrees")}`;
  const index = normalized.lastIndexOf(worktreesMarker);
  if (index >= 0 && normalized.endsWith(worktreesMarker) === false) {
    const prefix = normalized.slice(0, index);
    if (prefix.length > 0) return stripTrailingSeparators(prefix);
  }
  if (basename(normalized) === ".git") return dirname(normalized);
  return normalized;
}

function stripTrailingSeparators(value: string): string {
  const stripped = value.replace(/[\\/]+$/, "");
  return stripped.length === 0 ? value : stripped;
}

/** Stable 16-hex identity for a common dir. */
export function workspaceIdentityFor(commonDir: string): string {
  return createHash("sha256").update(commonDir).digest("hex").slice(0, 16);
}

async function realpathOrResolve(path: string): Promise<string> {
  return await realpath(path).catch(() => resolve(path)); // swarmx: intentional-swallow the path may not exist yet
}

function git(directory: string, args: readonly string[], timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    execFile(
      "git",
      [...args],
      { cwd: directory, encoding: "utf8", timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error !== null) {
          resolvePromise(undefined);
          return;
        }
        const value = typeof stdout === "string" ? stdout.trim() : "";
        resolvePromise(value.length === 0 ? undefined : value);
      },
    );
  });
}

async function readGitFile(directory: string): Promise<string | undefined> {
  const entry = await lstat(join(directory, ".git")).catch(() => undefined); // swarmx: intentional-swallow absence is the expected probe result
  if (entry === undefined) return undefined;
  if (entry.isDirectory()) return join(directory, ".git");
  if (!entry.isFile()) return undefined;
  const content = await readFile(join(directory, ".git"), "utf8").catch(() => undefined); // swarmx: intentional-swallow an unreadable .git is treated as absent
  const match = content?.match(/^gitdir:\s*(.+)\s*$/m);
  return match?.[1] === undefined ? undefined : resolve(directory, match[1]);
}

/** Walks up from `directory` looking for a `.git` directory/file or a bare repo. */
async function discoverGitDir(
  directory: string,
): Promise<{ readonly gitDir: string; readonly worktreeRoot: string; readonly bare: boolean } | undefined> {
  let current = directory;
  for (;;) {
    const gitDir = await readGitFile(current);
    if (gitDir !== undefined) return { gitDir, worktreeRoot: current, bare: false };
    // Bare repository: HEAD + objects next to each other, no `.git` child.
    const head = await lstat(join(current, "HEAD")).catch(() => undefined); // swarmx: intentional-swallow absence is the expected probe result
    const objects = await lstat(join(current, "objects")).catch(() => undefined); // swarmx: intentional-swallow absence is the expected probe result
    if (head?.isFile() === true && objects?.isDirectory() === true) {
      return { gitDir: current, worktreeRoot: current, bare: true };
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function identityFromParts(input: {
  readonly commonDir: string;
  readonly repoRoot: string;
  readonly workspaceRoot: string;
  readonly source: "git" | "filesystem";
  readonly hostProjectID?: string;
  readonly origin?: string;
}): WorkspaceIdentity {
  const repoRoot = stripTrailingSeparators(input.repoRoot);
  const workspaceRoot = stripTrailingSeparators(input.workspaceRoot);
  const isPrimary = repoRoot === workspaceRoot;
  return {
    repoIdentity: workspaceIdentityFor(input.commonDir),
    repoRoot,
    workspaceRoot,
    ...(input.hostProjectID === undefined ? {} : { hostProjectID: input.hostProjectID }),
    ...(input.origin === undefined ? {} : { origin: input.origin }),
    source: input.source,
    isPrimary,
    ...(isPrimary ? {} : { worktreeName: basename(repoRoot) }),
  };
}

/**
 * Resolves one directory to its repository identity.
 *
 * Git is authoritative; when it is missing or fails (sandbox, fixture, timeout)
 * the filesystem is walked instead so a workspace still has a stable identity.
 */
export async function resolveWorkspaceIdentity(
  options: ResolveWorkspaceIdentityOptions,
): Promise<WorkspaceIdentity> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const directory = await realpathOrResolve(options.directory);

  const [commonDirRaw, toplevelRaw, bareRaw] = await Promise.all([
    git(directory, ["rev-parse", "--git-common-dir"], timeoutMs),
    git(directory, ["rev-parse", "--show-toplevel"], timeoutMs),
    git(directory, ["rev-parse", "--is-bare-repository"], timeoutMs),
  ]);

  if (commonDirRaw !== undefined) {
    const commonDir = await realpathOrResolve(resolve(directory, commonDirRaw));
    const bare = bareRaw === "true";
    const workspaceRoot = deriveWorkspaceRoot(commonDir);
    const repoRoot = toplevelRaw === undefined ? (bare ? workspaceRoot : directory) : await realpathOrResolve(toplevelRaw);
    const origin = await git(directory, ["remote", "get-url", "origin"], timeoutMs);
    return identityFromParts({
      commonDir,
      repoRoot,
      workspaceRoot,
      source: "git",
      ...(options.hostProjectID === undefined ? {} : { hostProjectID: options.hostProjectID }),
      ...(origin === undefined ? {} : { origin }),
    });
  }

  // Filesystem fallback: fixtures and sandboxes without git.
  const discovered = await discoverGitDir(directory);
  if (discovered !== undefined) {
    const commonDir = await realpathOrResolve(discovered.gitDir);
    const workspaceRoot = discovered.bare ? commonDir : deriveWorkspaceRoot(commonDir);
    return identityFromParts({
      commonDir,
      repoRoot: discovered.worktreeRoot,
      workspaceRoot,
      source: "filesystem",
      ...(options.hostProjectID === undefined ? {} : { hostProjectID: options.hostProjectID }),
    });
  }
  return identityFromParts({
    commonDir: directory,
    repoRoot: directory,
    workspaceRoot: directory,
    source: "filesystem",
    ...(options.hostProjectID === undefined ? {} : { hostProjectID: options.hostProjectID }),
  });
}

/** True when two identities name the same clone (worktrees included). */
export function isSameRepository(
  left: Pick<WorkspaceIdentity, "repoIdentity">,
  right: Pick<WorkspaceIdentity, "repoIdentity">,
): boolean {
  return left.repoIdentity === right.repoIdentity;
}

/** Project-key classification against the active identity. */
export type ProjectKeyClassification =
  | { readonly kind: "canonical"; readonly resolvedPath: string }
  | { readonly kind: "alias"; readonly resolvedPath: string; readonly aliasKind: ProjectKeyAliasKind }
  | { readonly kind: "foreign"; readonly resolvedPath: string; readonly repoIdentity: string }
  | { readonly kind: "unresolved"; readonly requestedPath?: string };

/** Why a project key was accepted as an alias of the active repository. */
export type ProjectKeyAliasKind = "bare-name" | "worktree" | "subdirectory" | "parent-checkout" | "workspace-root";

export interface ClassifyProjectKeyOptions {
  /** Per-git-call deadline for resolving the requested path. */
  readonly timeoutMs?: number;
}

/**
 * Classifies a caller-supplied `project_key` against the active identity.
 *
 * Same repository (worktree, subdirectory, parent checkout, bare name) is an
 * alias; only a different `repoIdentity` is a conflict.
 */
export async function classifyProjectKey(
  identity: WorkspaceIdentity,
  projectKey: string,
  options: ClassifyProjectKeyOptions = {},
): Promise<ProjectKeyClassification> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const requested = projectKey.trim();
  if (requested.length === 0) return { kind: "canonical", resolvedPath: identity.repoRoot };

  if (!isAbsolute(requested) && !/[\\/]/.test(requested)) {
    const matchesActive =
      requested.toLowerCase() === basename(identity.repoRoot).toLowerCase() ||
      requested.toLowerCase() === basename(identity.workspaceRoot).toLowerCase();
    if (matchesActive) {
      return { kind: "alias", resolvedPath: identity.repoRoot, aliasKind: "bare-name" };
    }
    const candidatePath = resolve(identity.repoRoot, requested);
    if ((await lstat(candidatePath).catch(() => undefined)) === undefined) { // swarmx: intentional-swallow absence is the expected probe result
      // swarmx: intentional-swallow absence is the expected probe result
      return { kind: "unresolved", requestedPath: candidatePath };
    }
    return await classifyExistingPath(identity, candidatePath, timeoutMs);
  }

  const requestedPath = isAbsolute(requested) ? requested : resolve(identity.repoRoot, requested);
  const existing = await lstat(requestedPath).catch(() => undefined); // swarmx: intentional-swallow absence is the expected probe result
  if (existing === undefined) return { kind: "unresolved", requestedPath };
  return await classifyExistingPath(identity, requestedPath, timeoutMs);
}

async function classifyExistingPath(
  identity: WorkspaceIdentity,
  requestedPath: string,
  timeoutMs: number,
): Promise<ProjectKeyClassification> {
  const real = await realpathOrResolve(requestedPath);
  if (real === identity.repoRoot) return { kind: "canonical", resolvedPath: real };
  if (real === identity.workspaceRoot) {
    return { kind: "alias", resolvedPath: identity.repoRoot, aliasKind: "workspace-root" };
  }
  // Path containment needs no git: a subdirectory of the current worktree or
  // of the primary checkout belongs to the same workspace by construction.
  if (isWithin(identity.repoRoot, real) || isWithin(identity.workspaceRoot, real)) {
    return { kind: "alias", resolvedPath: identity.repoRoot, aliasKind: "subdirectory" };
  }
  const requestedIdentity = await resolveWorkspaceIdentity({
    directory: real,
    timeoutMs,
    ...(identity.hostProjectID === undefined ? {} : { hostProjectID: identity.hostProjectID }),
  });
  if (requestedIdentity.repoIdentity !== identity.repoIdentity) {
    return { kind: "foreign", resolvedPath: real, repoIdentity: requestedIdentity.repoIdentity };
  }
  if (requestedIdentity.repoRoot === identity.workspaceRoot) {
    return { kind: "alias", resolvedPath: identity.repoRoot, aliasKind: "parent-checkout" };
  }
  return { kind: "alias", resolvedPath: identity.repoRoot, aliasKind: "worktree" };
}

function isWithin(root: string, target: string): boolean {
  const relativePath = relative(root, target);
  return (
    relativePath.length > 0 &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${sep}`) &&
    !isAbsolute(relativePath)
  );
}

/** Row persisted for every worktree ever seen. */
export function workspacePathRow(identity: WorkspaceIdentity, now: number): WorkspacePathRow {
  return {
    path: identity.repoRoot,
    repoIdentity: identity.repoIdentity,
    worktreeName: identity.worktreeName ?? null,
    isPrimary: identity.isPrimary,
    lastSeenAt: now,
  };
}

/**
 * Upserts the current worktree (and the primary checkout) into
 * `swarmx_workspace_paths`.
 *
 * Best effort by design: identity is still usable when the table is missing or
 * the database is read-only.
 */
export async function recordWorkspacePath(
  db: DatabaseAdapter,
  identity: WorkspaceIdentity,
  now = Date.now(),
): Promise<void> {
  const rows = [workspacePathRow(identity, now)];
  if (!identity.isPrimary) {
    rows.push({
      path: identity.workspaceRoot,
      repoIdentity: identity.repoIdentity,
      worktreeName: null,
      isPrimary: true,
      lastSeenAt: now,
    });
  }
  for (const row of rows) {
    await db.query(
      `INSERT INTO swarmx_workspace_paths (path, repo_identity, worktree_name, is_primary, last_seen_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         repo_identity = excluded.repo_identity,
         worktree_name = excluded.worktree_name,
         is_primary = excluded.is_primary,
         last_seen_at = excluded.last_seen_at`,
      [row.path, row.repoIdentity, row.worktreeName, row.isPrimary ? 1 : 0, row.lastSeenAt],
    );
  }
}

// ---------------------------------------------------------------------------
// Per-session runtime state
// ---------------------------------------------------------------------------

interface SessionWorkspaceContext {
  readonly sessionID: string | undefined;
  projectPath?: string;
  workspace?: WorkspaceIdentity;
}

/**
 * Per-session runtime state backed by `AsyncLocalStorage`.
 *
 * Replaces the shared mutable `runtime.projectPath` / `activeSessionID`
 * singleton: parallel coordinators and workers each see their own session.
 */
export interface SessionWorkspaceScope {
  /** Runs `fn` with the state of `sessionID` (reuses an identical parent scope). */
  run<T>(sessionID: string | undefined, fn: () => T): T;
  /** Session of the current async context. */
  sessionID(): string | undefined;
  /** Canonical project root of the current async context. */
  projectPath(): string | undefined;
  /** Workspace identity of the current async context. */
  workspace(): WorkspaceIdentity | undefined;
  /** Records the resolved identity on the current context. */
  setWorkspace(identity: WorkspaceIdentity): void;
}

export function createSessionWorkspaceScope(): SessionWorkspaceScope {
  const storage = new AsyncLocalStorage<SessionWorkspaceContext>();
  return {
    run<T>(sessionID: string | undefined, fn: () => T): T {
      const current = storage.getStore();
      if (current !== undefined && (sessionID === undefined || current.sessionID === sessionID)) {
        return fn();
      }
      return storage.run({ sessionID }, fn);
    },
    sessionID(): string | undefined {
      return storage.getStore()?.sessionID;
    },
    projectPath(): string | undefined {
      return storage.getStore()?.projectPath;
    },
    workspace(): WorkspaceIdentity | undefined {
      return storage.getStore()?.workspace;
    },
    setWorkspace(identity: WorkspaceIdentity): void {
      const current = storage.getStore();
      if (current !== undefined) {
        current.workspace = identity;
        current.projectPath = identity.repoRoot;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Per-session identity cache
// ---------------------------------------------------------------------------

export interface WorkspaceResolverOptions {
  /** Session directory reader (production: `ctx.session.get(...).location.directory`). */
  readonly resolveDirectory: (sessionID: string) => Promise<string | undefined>;
  /** OpenCode project id, diagnostic only. */
  readonly hostProjectID?: string;
  /** Used when no session is known (setup path). */
  readonly fallbackDirectory?: string;
  /** Per-git-call deadline. */
  readonly timeoutMs?: number;
  /** Clock override for tests. */
  readonly now?: () => number;
}

interface CachedWorkspace {
  readonly directory: string;
  readonly identity: Promise<WorkspaceIdentity>;
}

/**
 * Resolves and caches one {@link WorkspaceIdentity} per session.
 *
 * A session moved to another worktree reports a new directory, which invalidates
 * the cached entry (`session.move` needs no explicit hook).
 */
export class WorkspaceResolver {
  private readonly cache = new Map<string, CachedWorkspace>();
  private readonly options: WorkspaceResolverOptions;

  constructor(options: WorkspaceResolverOptions) {
    this.options = options;
  }

  /** Cached identity for a session; recomputed when its directory changed. */
  async resolve(sessionID: string | undefined): Promise<WorkspaceIdentity | undefined> {
    if (sessionID === undefined) {
      if (this.options.fallbackDirectory === undefined) return undefined;
      return await this.resolveAt(this.options.fallbackDirectory);
    }
    const directory = await this.options.resolveDirectory(sessionID).catch(() => undefined); // swarmx: intentional-swallow a missing session falls back to the setup path
    if (directory === undefined) {
      return this.options.fallbackDirectory === undefined
        ? undefined
        : await this.resolveAt(this.options.fallbackDirectory);
    }
    const cached = this.cache.get(sessionID);
    if (cached !== undefined && cached.directory === directory) return await cached.identity;
    const identity = this.resolveAt(directory);
    this.cache.set(sessionID, { directory, identity });
    return await identity;
  }

  /** Resolves an arbitrary directory without touching the session cache. */
  async resolveAt(directory: string): Promise<WorkspaceIdentity> {
    return await resolveWorkspaceIdentity({
      directory,
      ...(this.options.hostProjectID === undefined ? {} : { hostProjectID: this.options.hostProjectID }),
      ...(this.options.timeoutMs === undefined ? {} : { timeoutMs: this.options.timeoutMs }),
    });
  }

  /** Drops one session (or every session) from the cache. */
  invalidate(sessionID?: string): void {
    if (sessionID === undefined) this.cache.clear();
    else this.cache.delete(sessionID);
  }
}
