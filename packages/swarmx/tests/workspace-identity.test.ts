/**
 * Workspace identity: one identity per repository, not per session directory.
 *
 * Covers the reference bug (a worker session in a nested worktree validated
 * against the parent checkout) plus bare-name aliases, unrelated repositories,
 * session moves, the filesystem fallback and per-session runtime isolation.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createLibSQLAdapter } from "swarm-mail";

import { LocalToolError, type SwarmxRuntime } from "../src/types";
import {
  WorkspaceResolver,
  classifyProjectKey,
  createSessionWorkspaceScope,
  deriveWorkspaceRoot,
  recordWorkspacePath,
  resolveWorkspaceIdentity,
  workspaceIdentityFor,
} from "../src/workspace";
import { ensureWorkUnitSchema } from "../src/workunit/schema";
import { syncWorkspace, validateProjectRoot } from "../src/tools/runtime";

const roots: string[] = [];

function tempRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `swarmx-ws-${label}-`));
  roots.push(root);
  return root;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "swarmx",
      GIT_AUTHOR_EMAIL: "swarmx@example.test",
      GIT_COMMITTER_NAME: "swarmx",
      GIT_COMMITTER_EMAIL: "swarmx@example.test",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    },
  }).trim();
}

function initRepo(directory: string): void {
  mkdirSync(directory, { recursive: true });
  git(directory, "init", "-q");
  writeFileSync(join(directory, "README.md"), "# fixture\n");
  git(directory, "add", ".");
  git(directory, "commit", "-q", "-m", "init");
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("WorkspaceIdentity", () => {
  let parentRepo: string;
  let nestedWorktree: string;
  let unrelatedRepo: string;

  beforeAll(() => {
    parentRepo = join(tempRoot("parent"), "parent-repo");
    initRepo(parentRepo);
    nestedWorktree = join(parentRepo, ".swarm", "worktrees", "cell-1");
    git(parentRepo, "worktree", "add", "-q", nestedWorktree, "-b", "cell-1");
    unrelatedRepo = join(tempRoot("other"), "other-repo");
    initRepo(unrelatedRepo);
  });

  test("repo identity is shared by a worktree, its subdirectory and the parent checkout", async () => {
    const parent = await resolveWorkspaceIdentity({ directory: parentRepo });
    const worktree = await resolveWorkspaceIdentity({ directory: nestedWorktree });
    const sourceDirectory = join(nestedWorktree, "src");
    mkdirSync(sourceDirectory, { recursive: true });
    const subdirectory = await resolveWorkspaceIdentity({ directory: sourceDirectory });

    expect(worktree.repoIdentity).toBe(parent.repoIdentity);
    expect(subdirectory.repoIdentity).toBe(parent.repoIdentity);
    // The review scope is the git toplevel of the CURRENT worktree, not the checkout.
    expect(worktree.repoRoot).toBe(nestedWorktree);
    expect(parent.repoRoot).toBe(parentRepo);
    expect(worktree.workspaceRoot).toBe(parentRepo);
    expect(worktree.isPrimary).toBe(false);
    expect(worktree.worktreeName).toBe("cell-1");
    expect(parent.isPrimary).toBe(true);
  });

  test("repo identity is sha256(realpath(commonDir)).slice(0,16)", async () => {
    const parent = await resolveWorkspaceIdentity({ directory: parentRepo });
    const commonDir = git(parentRepo, "rev-parse", "--git-common-dir");
    expect(parent.repoIdentity).toBe(workspaceIdentityFor(join(parentRepo, commonDir)));
    expect(parent.repoIdentity).toMatch(/^[0-9a-f]{16}$/);
  });

  test("a different clone has a different identity", async () => {
    const parent = await resolveWorkspaceIdentity({ directory: parentRepo });
    const other = await resolveWorkspaceIdentity({ directory: unrelatedRepo });
    expect(other.repoIdentity).not.toBe(parent.repoIdentity);
  });

  test("bare project name is an alias of the active repository", async () => {
    const identity = await resolveWorkspaceIdentity({ directory: nestedWorktree });
    const classified = await classifyProjectKey(identity, basename(parentRepo));
    expect(classified).toMatchObject({ kind: "alias", aliasKind: "bare-name", resolvedPath: nestedWorktree });
  });

  test("parent checkout path is an alias, not a conflict", async () => {
    const identity = await resolveWorkspaceIdentity({ directory: nestedWorktree });
    const classified = await classifyProjectKey(identity, parentRepo);
    expect(classified).toMatchObject({ kind: "alias", resolvedPath: nestedWorktree });
  });

  test("an unrelated repository is foreign and carries its identity", async () => {
    const identity = await resolveWorkspaceIdentity({ directory: nestedWorktree });
    const other = await resolveWorkspaceIdentity({ directory: unrelatedRepo });
    const classified = await classifyProjectKey(identity, unrelatedRepo);
    expect(classified.kind).toBe("foreign");
    if (classified.kind !== "foreign") throw new Error("unreachable");
    expect(classified.repoIdentity).toBe(other.repoIdentity);
    expect(classified.repoIdentity).not.toBe(identity.repoIdentity);
  });

  test("a missing path is unresolved, never a false conflict", async () => {
    const identity = await resolveWorkspaceIdentity({ directory: parentRepo });
    const classified = await classifyProjectKey(identity, join(parentRepo, "does", "not", "exist"));
    expect(classified.kind).toBe("unresolved");
  });

  test("filesystem fallback: a .git directory resolves without git metadata", async () => {
    const fixture = tempRoot("fs-fallback");
    mkdirSync(join(fixture, ".git"), { recursive: true });
    const identity = await resolveWorkspaceIdentity({ directory: fixture });
    expect(identity.source).toBe("filesystem");
    expect(identity.repoRoot).toBe(fixture);
    expect(identity.repoIdentity).toBe(workspaceIdentityFor(join(fixture, ".git")));
  });

  test("deriveWorkspaceRoot handles checkout, worktree gitdir and bare repo", () => {
    expect(deriveWorkspaceRoot("/repo/.git")).toBe("/repo");
    expect(deriveWorkspaceRoot("/repo/.git/worktrees/cell-1")).toBe("/repo");
    expect(deriveWorkspaceRoot("/srv/repo.git")).toBe("/srv/repo.git");
  });
});

describe("P0 workspace paths migration", () => {
  test("a P0 shell is reshaped, rows are salvaged by path and recordWorkspacePath works", async () => {
    const db = await createLibSQLAdapter({ url: ":memory:" });
    try {
      // A P0 database already has the full schema plus missions carrying an identity.
      await ensureWorkUnitSchema(db);
      await db.query(
        `INSERT INTO swarmx_missions
          (id, project, session_id, mission_id, state, fence, repo_identity, created_at, updated_at)
         VALUES ('mission:old', 'proj', 'sess', 'm1', 'OPEN', 1, 'identity-old', 1, 1)`,
      );
      // Regress the workspace paths table to the P0 shell shape, as shipped.
      await db.exec(`DROP TABLE swarmx_workspace_paths`);
      await db.exec(`CREATE TABLE swarmx_workspace_paths (
        mission_pk TEXT NOT NULL,
        unit_id TEXT,
        kind TEXT NOT NULL,
        path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (mission_pk, kind, path)
      )`);
      await db.exec(`INSERT INTO swarmx_workspace_paths (mission_pk, unit_id, kind, path, created_at)
        VALUES ('mission:old', NULL, 'repo', '/salvaged/worktree', 42)`);

      // Must not throw: the repo_identity index cannot be created on the shell.
      await ensureWorkUnitSchema(db);
      await ensureWorkUnitSchema(db);

      const salvaged = await db.query(
        "SELECT repo_identity, last_seen_at FROM swarmx_workspace_paths WHERE path = '/salvaged/worktree'",
      );
      expect(salvaged.rows.length).toBe(1);
      const salvagedRow = salvaged.rows[0];
      expect(typeof salvagedRow === "object" && salvagedRow !== null ? Reflect.get(salvagedRow, "repo_identity") : undefined).toBe("identity-old");
      expect(typeof salvagedRow === "object" && salvagedRow !== null ? Reflect.get(salvagedRow, "last_seen_at") : undefined).toBe(42);

      const root = join(tempRoot("p0"), "repo");
      initRepo(root);
      const identity = await resolveWorkspaceIdentity({ directory: root });
      await recordWorkspacePath(db, identity, 123);
      const recorded = await db.query("SELECT path, repo_identity FROM swarmx_workspace_paths WHERE last_seen_at = 123");
      expect(recorded.rows.length).toBeGreaterThan(0);
      const recordedRow = recorded.rows[0];
      expect(typeof recordedRow === "object" && recordedRow !== null ? Reflect.get(recordedRow, "repo_identity") : undefined).toBe(identity.repoIdentity);
    } finally {
      await db.close?.();
    }
  });
});

describe("per-session workspace runtime", () => {
  let parentRepo: string;
  let nestedWorktree: string;
  let unrelatedRepo: string;

  beforeAll(() => {
    parentRepo = join(tempRoot("rt-parent"), "parent-repo");
    initRepo(parentRepo);
    nestedWorktree = join(parentRepo, "worktrees", "cell-1");
    git(parentRepo, "worktree", "add", "-q", nestedWorktree, "-b", "cell-1");
    unrelatedRepo = join(tempRoot("rt-other"), "other-repo");
    initRepo(unrelatedRepo);
  });

  function runtimeFor(directory: string, resolver: WorkspaceResolver): SwarmxRuntime {
    const scope = createSessionWorkspaceScope();
    const runtime: SwarmxRuntime = {
      runTool: async () => ({}),
      projectID: "host-project",
      workspaceScope: scope,
      resolveWorkspace: async (sessionID) => resolver.resolve(sessionID),
    };
    return runtime;
  }

  test("nested worktree session + parent project_key starts the review scope, no conflict", async () => {
    const resolver = new WorkspaceResolver({
      resolveDirectory: async () => nestedWorktree,
      hostProjectID: "host-project",
    });
    const runtime = runtimeFor(nestedWorktree, resolver);
    await runtime.workspaceScope!.run("ses_worker", async () => {
      await syncWorkspace(runtime, "ses_worker");
      const root = await validateProjectRoot(runtime, "swarm_review", parentRepo);
      expect(root).toBe(nestedWorktree);
    });
  });

  test("absent project_key derives from the session", async () => {
    const resolver = new WorkspaceResolver({
      resolveDirectory: async () => nestedWorktree,
      hostProjectID: "host-project",
    });
    const runtime = runtimeFor(nestedWorktree, resolver);
    await runtime.workspaceScope!.run("ses_worker", async () => {
      await syncWorkspace(runtime, "ses_worker");
      expect(await validateProjectRoot(runtime, "swarm_review", undefined)).toBe(nestedWorktree);
    });
  });

  test("unrelated repository is an identity_conflict carrying both identities", async () => {
    const resolver = new WorkspaceResolver({
      resolveDirectory: async () => nestedWorktree,
      hostProjectID: "host-project",
    });
    const runtime = runtimeFor(nestedWorktree, resolver);
    const active = await resolveWorkspaceIdentity({ directory: nestedWorktree });
    const other = await resolveWorkspaceIdentity({ directory: unrelatedRepo });
    await runtime.workspaceScope!.run("ses_worker", async () => {
      await syncWorkspace(runtime, "ses_worker");
      const error = await validateProjectRoot(runtime, "swarm_review", unrelatedRepo).catch(
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(LocalToolError);
      const message = (error as LocalToolError).message;
      expect(message).toContain("identity_conflict");
      expect(message).toContain(active.repoIdentity);
      expect(message).toContain(other.repoIdentity);
    });
  });

  test("two sessions in different worktrees never share project state", async () => {
    const directories = new Map([
      ["ses_a", nestedWorktree],
      ["ses_b", parentRepo],
    ]);
    const resolver = new WorkspaceResolver({
      resolveDirectory: async (sessionID) => directories.get(sessionID),
      hostProjectID: "host-project",
    });
    const scope = createSessionWorkspaceScope();
    const runtime: SwarmxRuntime = {
      runTool: async () => ({}),
      projectID: "host-project",
      workspaceScope: scope,
      resolveWorkspace: async (sessionID) => resolver.resolve(sessionID),
    };
    const [rootA, rootB] = await Promise.all([
      scope.run("ses_a", async () => {
        await syncWorkspace(runtime, "ses_a");
        return scope.projectPath();
      }),
      scope.run("ses_b", async () => {
        await syncWorkspace(runtime, "ses_b");
        return scope.projectPath();
      }),
    ]);
    expect(rootA).toBe(nestedWorktree);
    expect(rootB).toBe(parentRepo);
  });

  test("a session moved to another worktree is re-resolved (session.move)", async () => {
    let directory = nestedWorktree;
    const resolver = new WorkspaceResolver({
      resolveDirectory: async () => directory,
      hostProjectID: "host-project",
    });
    const first = await resolver.resolve("ses_moved");
    directory = parentRepo;
    const second = await resolver.resolve("ses_moved");
    expect(first?.repoRoot).toBe(nestedWorktree);
    expect(second?.repoRoot).toBe(parentRepo);
    expect(first?.repoIdentity).toBe(second?.repoIdentity);
  });
});
