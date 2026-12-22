/**
 * Swarm Worktree Isolation Tests
 *
 * TDD: These tests verify git worktree isolation mode behavior.
 * Tests require git to be available.
 *
 * Credit: Patterns inspired by https://github.com/nexxeln/opencode-config
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  swarm_worktree_create,
  swarm_worktree_checkpoint,
  swarm_worktree_merge,
  swarm_worktree_cleanup,
  swarm_worktree_list,
  canUseWorktreeIsolation,
  getStartCommit,
  resetToStartCommit,
  checkpointCoversWorktree,
  removalRefusal,
} from "./swarm-worktree";

// ============================================================================
// Test Utilities
// ============================================================================

const mockContext = {
  sessionID: `test-worktree-${Date.now()}`,
  messageID: `test-message-${Date.now()}`,
  agent: "test-agent",
  abort: new AbortController().signal,
};

let testDir: string;
let startCommit: string;

/**
 * Create a temporary git repository for testing
 */
async function createTestRepo(): Promise<string> {
  const dir = join(tmpdir(), `swarm-worktree-test-${Date.now()}`);
  mkdirSync(dir, { recursive: true });

  // Initialize git repo
  await Bun.$`git init`.cwd(dir).quiet();
  await Bun.$`git config user.email "test@test.com"`.cwd(dir).quiet();
  await Bun.$`git config user.name "Test User"`.cwd(dir).quiet();

  // Create initial commit
  writeFileSync(join(dir, "README.md"), "# Test Project\n");
  await Bun.$`git add .`.cwd(dir).quiet();
  await Bun.$`git commit -m "Initial commit"`.cwd(dir).quiet();

  // Create second commit (so we have history)
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/index.ts"), "export const foo = 'bar';\n");
  await Bun.$`git add .`.cwd(dir).quiet();
  await Bun.$`git commit -m "Add src/index.ts"`.cwd(dir).quiet();

  return dir;
}

/**
 * Clean up test repository
 */
function cleanupTestRepo(dir: string): void {
  if (existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Get current HEAD commit
 */
async function getHeadCommit(dir: string): Promise<string> {
  const result = await Bun.$`git rev-parse HEAD`.cwd(dir).quiet();
  return result.stdout.toString().trim();
}

/**
 * Check if git is available
 */
async function isGitAvailable(): Promise<boolean> {
  try {
    const result = await Bun.$`git --version`.quiet().nothrow();
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * Seed a checkpoint ref directly (test setup for reset guards).
 */
async function seedCheckpointRef(
  dir: string,
  cell: string,
  attempt = 1,
): Promise<string> {
  const head = await getHeadCommit(dir);
  const ref = `refs/swarmx/checkpoints/${cell}/${attempt}`;
  await Bun.$`git update-ref ${ref} ${head}`.cwd(dir).quiet();
  return ref;
}

/**
 * Force-remove all swarm worktrees, bypassing tool guards.
 * Used only for test teardown so one failing guard test cannot leak state.
 */
async function forceRemoveAllWorktrees(dir: string): Promise<void> {
  const result = await Bun.$`git worktree list --porcelain`
    .cwd(dir)
    .quiet()
    .nothrow();
  if (result.exitCode !== 0) return;

  const worktreeDir = join(dir, ".swarm/worktrees");
  const paths = result.stdout
    .toString()
    .split("\n")
    .filter((line) => line.startsWith("worktree ") && line.includes(worktreeDir))
    .map((line) => line.slice("worktree ".length));

  for (const path of paths) {
    await Bun.$`git worktree unlock ${path}`.cwd(dir).quiet().nothrow();
    await Bun.$`git worktree remove --force ${path}`.cwd(dir).quiet().nothrow();
  }
  await Bun.$`git worktree prune`.cwd(dir).quiet().nothrow();
}

// ============================================================================
// Test Setup
// ============================================================================

beforeAll(async () => {
  const gitAvailable = await isGitAvailable();
  if (!gitAvailable) {
    console.warn("Git not available, skipping worktree tests");
    return;
  }

  testDir = await createTestRepo();
  startCommit = await getHeadCommit(testDir);
});

afterAll(() => {
  if (testDir) {
    cleanupTestRepo(testDir);
  }
});

// ============================================================================
// Helper Function Tests
// ============================================================================

describe("canUseWorktreeIsolation", () => {
  it("returns true for clean git repo", async () => {
    if (!testDir) return;

    const result = await canUseWorktreeIsolation(testDir);
    expect(result.canUse).toBe(true);
  });

  it("returns false for non-git directory", async () => {
    const nonGitDir = join(tmpdir(), `non-git-${Date.now()}`);
    mkdirSync(nonGitDir, { recursive: true });

    try {
      const result = await canUseWorktreeIsolation(nonGitDir);
      expect(result.canUse).toBe(false);
      expect(result.reason).toContain("Not a git repository");
    } finally {
      rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  it("returns false when uncommitted changes exist", async () => {
    if (!testDir) return;

    // Create uncommitted change
    writeFileSync(join(testDir, "dirty.txt"), "uncommitted");

    try {
      const result = await canUseWorktreeIsolation(testDir);
      expect(result.canUse).toBe(false);
      expect(result.reason).toContain("Uncommitted");
    } finally {
      // Clean up
      rmSync(join(testDir, "dirty.txt"));
    }
  });
});

describe("getStartCommit", () => {
  it("returns current HEAD commit", async () => {
    if (!testDir) return;

    const commit = await getStartCommit(testDir);
    expect(commit).toMatch(/^[a-f0-9]{40}$/);
    expect(commit).toBe(startCommit);
  });

  it("returns null for non-git directory", async () => {
    const nonGitDir = join(tmpdir(), `non-git-${Date.now()}`);
    mkdirSync(nonGitDir, { recursive: true });

    try {
      const commit = await getStartCommit(nonGitDir);
      expect(commit).toBeNull();
    } finally {
      rmSync(nonGitDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// swarm_worktree_create Tests
// ============================================================================

describe("swarm_worktree_create", () => {
  afterEach(async () => {
    // Clean up any worktrees created during tests
    if (testDir) {
      await swarm_worktree_cleanup.execute(
        { project_path: testDir, cleanup_all: true, force: true },
        mockContext,
      );
    }
  });

  it("creates a git worktree for a task", async () => {
    if (!testDir) return;

    const result = await swarm_worktree_create.execute(
      {
        project_path: testDir,
        task_id: "bd-test-123.1",
        start_commit: startCommit,
      },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.worktree_path).toContain("bd-test-123.1");
    expect(parsed.worktree_path).toContain(".swarm/worktrees");
    expect(parsed.created_at_commit).toBe(startCommit);

    // Verify worktree exists
    expect(existsSync(parsed.worktree_path)).toBe(true);
  });

  it("returns error if worktree already exists", async () => {
    if (!testDir) return;

    // Create first worktree
    await swarm_worktree_create.execute(
      {
        project_path: testDir,
        task_id: "bd-duplicate",
        start_commit: startCommit,
      },
      mockContext,
    );

    // Try to create duplicate
    const result = await swarm_worktree_create.execute(
      {
        project_path: testDir,
        task_id: "bd-duplicate",
        start_commit: startCommit,
      },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(false);
    expect(parsed.error).toContain("already exists");
  });

  it("returns error for non-git directory", async () => {
    const nonGitDir = join(tmpdir(), `non-git-${Date.now()}`);
    mkdirSync(nonGitDir, { recursive: true });

    try {
      const result = await swarm_worktree_create.execute(
        {
          project_path: nonGitDir,
          task_id: "bd-test",
          start_commit: "abc123",
        },
        mockContext,
      );

      const parsed = JSON.parse(result);
      expect(parsed.success).toBe(false);
      expect(parsed.error).toContain("not a git repository");
    } finally {
      rmSync(nonGitDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// swarm_worktree_list Tests
// ============================================================================

describe("swarm_worktree_list", () => {
  afterEach(async () => {
    if (testDir) {
      await swarm_worktree_cleanup.execute(
        { project_path: testDir, cleanup_all: true, force: true },
        mockContext,
      );
    }
  });

  it("lists all worktrees for a project", async () => {
    if (!testDir) return;

    // Create some worktrees
    await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-list-1", start_commit: startCommit },
      mockContext,
    );
    await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-list-2", start_commit: startCommit },
      mockContext,
    );

    const result = await swarm_worktree_list.execute(
      { project_path: testDir },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.worktrees).toBeInstanceOf(Array);
    expect(parsed.count).toBe(2);
    expect(parsed.worktrees.map((w: { task_id: string }) => w.task_id)).toContain("bd-list-1");
    expect(parsed.worktrees.map((w: { task_id: string }) => w.task_id)).toContain("bd-list-2");
  });

  it("returns empty list when no worktrees exist", async () => {
    if (!testDir) return;

    const result = await swarm_worktree_list.execute(
      { project_path: testDir },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.worktrees).toEqual([]);
    expect(parsed.count).toBe(0);
  });
});

// ============================================================================
// swarm_worktree_checkpoint Tests
// ============================================================================

describe("swarm_worktree_checkpoint", () => {
  afterEach(async () => {
    if (testDir) await forceRemoveAllWorktrees(testDir);
  });

  it("commits WIP changes and creates the checkpoint ref", async () => {
    if (!testDir) return;

    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-ckpt-dirty", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    writeFileSync(join(worktree_path, "wip.txt"), "work in progress\n");

    const result = await swarm_worktree_checkpoint.execute(
      {
        project_path: testDir,
        task_id: "bd-ckpt-dirty",
        cell: "cell-ckpt-dirty",
        attempt: 2,
      },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.dirty).toBe(true);
    expect(parsed.checkpoint_created).toBe(true);
    expect(parsed.checkpoint_ref).toBe(
      "refs/swarmx/checkpoints/cell-ckpt-dirty/2",
    );
    expect(parsed.checkpoint_commit).toMatch(/^[a-f0-9]{40}$/);

    // WIP commit message is explicit
    const message = await Bun.$`git log -1 --format=%s`
      .cwd(worktree_path)
      .quiet();
    expect(message.stdout.toString().trim()).toBe(
      "swarmx: wip cell-ckpt-dirty attempt 2",
    );

    // Worktree is clean after the checkpoint
    const status = await Bun.$`git status --porcelain`
      .cwd(worktree_path)
      .quiet();
    expect(status.stdout.toString().trim()).toBe("");

    // The ref keeps the commit reachable from the main repo
    const refCommit = await Bun.$`git rev-parse ${parsed.checkpoint_ref}`
      .cwd(testDir)
      .quiet();
    expect(refCommit.stdout.toString().trim()).toBe(parsed.checkpoint_commit);
  });

  it("creates a checkpoint ref at HEAD when the worktree is clean", async () => {
    if (!testDir) return;

    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-ckpt-clean", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    const head = await getHeadCommit(worktree_path);

    const result = await swarm_worktree_checkpoint.execute(
      { project_path: testDir, task_id: "bd-ckpt-clean", cell: "cell-ckpt-clean" },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.dirty).toBe(false);
    expect(parsed.checkpoint_created).toBe(false);
    expect(parsed.checkpoint_commit).toBe(head);
    expect(parsed.checkpoint_ref).toBe(
      "refs/swarmx/checkpoints/cell-ckpt-clean/1",
    );
  });

  it("returns an error when the worktree does not exist", async () => {
    if (!testDir) return;

    const result = await swarm_worktree_checkpoint.execute(
      { project_path: testDir, task_id: "bd-ckpt-missing" },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(false);
    expect(parsed.error).toContain("not found");
  });
});

// ============================================================================
// Removal Guard Helpers
// ============================================================================

describe("checkpointCoversWorktree", () => {
  afterEach(async () => {
    if (testDir) await forceRemoveAllWorktrees(testDir);
  });

  it("covers HEAD when the checkpoint is at HEAD", async () => {
    if (!testDir) return;

    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-covers-equal", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    const head = await getHeadCommit(worktree_path);

    expect(await checkpointCoversWorktree(testDir, head, head)).toBe(true);
  });

  it("covers an ancestor HEAD but not commits made after the checkpoint", async () => {
    if (!testDir) return;

    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-covers-advanced", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    const checkpoint = await getHeadCommit(worktree_path);

    writeFileSync(join(worktree_path, "later.ts"), "export const later = 1;\n");
    await Bun.$`git add .`.cwd(worktree_path).quiet();
    await Bun.$`git commit -m "Later work"`.cwd(worktree_path).quiet();
    const advanced = await getHeadCommit(worktree_path);

    // The checkpoint predates the new commit: it does not cover HEAD.
    expect(await checkpointCoversWorktree(testDir, checkpoint, advanced)).toBe(false);
    // But it does cover the older commit it descends from.
    expect(await checkpointCoversWorktree(testDir, advanced, checkpoint)).toBe(true);
  });

  it("returns false without a checkpoint commit", async () => {
    if (!testDir) return;

    expect(await checkpointCoversWorktree(testDir, null, startCommit)).toBe(false);
    expect(await checkpointCoversWorktree(testDir, startCommit, null)).toBe(false);
  });
});

describe("removalRefusal", () => {
  afterEach(async () => {
    if (testDir) await forceRemoveAllWorktrees(testDir);
  });

  it("allows a clean worktree already in main", async () => {
    if (!testDir) return;

    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-refusal-clean", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    const head = await getHeadCommit(worktree_path);

    const refusal = await removalRefusal({
      projectPath: testDir,
      taskId: "bd-refusal-clean",
      worktreePath: worktree_path,
      worktreeHead: head,
      dirty: false,
    });

    expect(refusal).toBeNull();
  });

  it("refuses unmerged commits until a checkpoint covers HEAD", async () => {
    if (!testDir) return;

    const taskId = "bd-refusal-unmerged";
    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: taskId, start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);

    writeFileSync(join(worktree_path, "work.ts"), "export const work = 1;\n");
    await Bun.$`git add .`.cwd(worktree_path).quiet();
    await Bun.$`git commit -m "Unmerged work"`.cwd(worktree_path).quiet();
    const head = await getHeadCommit(worktree_path);

    const refused = await removalRefusal({
      projectPath: testDir,
      taskId,
      worktreePath: worktree_path,
      worktreeHead: head,
      dirty: false,
    });
    expect(refused?.error_code).toBe("unmerged_commits");

    const checkpointResult = await swarm_worktree_checkpoint.execute(
      { project_path: testDir, task_id: taskId },
      mockContext,
    );
    const { checkpoint_commit } = JSON.parse(checkpointResult);

    const allowed = await removalRefusal({
      projectPath: testDir,
      taskId,
      worktreePath: worktree_path,
      worktreeHead: head,
      dirty: false,
      checkpointCommits: [checkpoint_commit],
    });
    expect(allowed).toBeNull();
  });

  it("refuses discard when the checkpoint predates HEAD", async () => {
    if (!testDir) return;

    const taskId = "bd-refusal-stale";
    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: taskId, start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);

    const checkpointResult = await swarm_worktree_checkpoint.execute(
      { project_path: testDir, task_id: taskId },
      mockContext,
    );
    const { checkpoint_commit } = JSON.parse(checkpointResult);

    writeFileSync(join(worktree_path, "more.ts"), "export const more = 2;\n");
    await Bun.$`git add .`.cwd(worktree_path).quiet();
    await Bun.$`git commit -m "More work"`.cwd(worktree_path).quiet();
    writeFileSync(join(worktree_path, "wip.ts"), "uncommitted\n");
    const head = await getHeadCommit(worktree_path);

    const refused = await removalRefusal({
      projectPath: testDir,
      taskId,
      worktreePath: worktree_path,
      worktreeHead: head,
      dirty: true,
      discard: true,
      checkpointCommits: [checkpoint_commit],
    });
    expect(refused?.error_code).toBe("checkpoint_required");
  });
});

// ============================================================================
// swarm_worktree_cleanup Tests
// ============================================================================

describe("swarm_worktree_cleanup", () => {
  it("removes a single worktree", async () => {
    if (!testDir) return;

    // Create worktree
    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-cleanup-single", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);

    // Remove it
    const result = await swarm_worktree_cleanup.execute(
      { project_path: testDir, task_id: "bd-cleanup-single" },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.removed_path).toBe(worktree_path);

    // Verify it's gone
    expect(existsSync(worktree_path)).toBe(false);
  });

  it("removes all worktrees when cleanup_all=true and force=true", async () => {
    if (!testDir) return;

    // Create multiple worktrees
    await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-cleanup-all-1", start_commit: startCommit },
      mockContext,
    );
    await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-cleanup-all-2", start_commit: startCommit },
      mockContext,
    );

    // Remove all
    const result = await swarm_worktree_cleanup.execute(
      { project_path: testDir, cleanup_all: true, force: true },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.removed_count).toBe(2);

    // Verify list is empty
    const listResult = await swarm_worktree_list.execute(
      { project_path: testDir },
      mockContext,
    );
    expect(JSON.parse(listResult).count).toBe(0);
  });

  it("is idempotent - no error if worktree doesn't exist", async () => {
    if (!testDir) return;

    const result = await swarm_worktree_cleanup.execute(
      { project_path: testDir, task_id: "bd-nonexistent" },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.already_removed).toBe(true);
  });
});

// ============================================================================
// swarm_worktree_cleanup Destructive Guards
// ============================================================================

describe("swarm_worktree_cleanup guards", () => {
  afterEach(async () => {
    if (testDir) await forceRemoveAllWorktrees(testDir);
  });

  it("refuses to remove a dirty worktree without discard", async () => {
    if (!testDir) return;

    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-guard-dirty", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    writeFileSync(join(worktree_path, "wip.txt"), "uncommitted work\n");

    const result = await swarm_worktree_cleanup.execute(
      { project_path: testDir, task_id: "bd-guard-dirty" },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(false);
    expect(parsed.error_code).toBe("worktree_dirty");
    expect(parsed.error).toMatch(/dirty/i);
    expect(existsSync(worktree_path)).toBe(true);
  });

  it("refuses discard without a checkpoint", async () => {
    if (!testDir) return;

    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-guard-discard", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    writeFileSync(join(worktree_path, "wip.txt"), "uncommitted work\n");

    const result = await swarm_worktree_cleanup.execute(
      { project_path: testDir, task_id: "bd-guard-discard", discard: true },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(false);
    expect(parsed.error_code).toBe("checkpoint_required");
    expect(parsed.error).toMatch(/checkpoint/i);
    expect(existsSync(worktree_path)).toBe(true);
  });

  it("removes a dirty worktree when discard=true and a checkpoint exists", async () => {
    if (!testDir) return;

    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-guard-discard-ok", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    writeFileSync(join(worktree_path, "wip.txt"), "uncommitted work\n");

    const checkpointResult = await swarm_worktree_checkpoint.execute(
      {
        project_path: testDir,
        task_id: "bd-guard-discard-ok",
        cell: "cell-guard-discard-ok",
      },
      mockContext,
    );
    expect(JSON.parse(checkpointResult).success).toBe(true);

    const result = await swarm_worktree_cleanup.execute(
      {
        project_path: testDir,
        task_id: "bd-guard-discard-ok",
        discard: true,
        checkpoint_cell: "cell-guard-discard-ok",
      },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(existsSync(worktree_path)).toBe(false);

    // Checkpoint ref survives the worktree removal (30-day retention)
    const refCommit = await Bun.$`git rev-parse --verify refs/swarmx/checkpoints/cell-guard-discard-ok/1`
      .cwd(testDir)
      .quiet()
      .nothrow();
    expect(refCommit.exitCode).toBe(0);
  });

  it("returns worktree_removal_failed with the path instead of deleting manually", async () => {
    if (!testDir) return;

    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-guard-locked", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);

    // A locked worktree cannot be removed, even by git worktree remove
    await Bun.$`git worktree lock ${worktree_path}`.cwd(testDir).quiet();

    const result = await swarm_worktree_cleanup.execute(
      { project_path: testDir, task_id: "bd-guard-locked" },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(false);
    expect(parsed.error_code).toBe("worktree_removal_failed");
    expect(parsed.error).toContain("worktree_removal_failed");
    expect(parsed.error).toContain(worktree_path);
    expect(parsed.worktree_path).toBe(worktree_path);

    // No silent rm -rf fallback: the directory is still there
    expect(existsSync(worktree_path)).toBe(true);

    // force:true is explicit and works once the lock is gone
    await Bun.$`git worktree unlock ${worktree_path}`.cwd(testDir).quiet();
    const forced = await swarm_worktree_cleanup.execute(
      { project_path: testDir, task_id: "bd-guard-locked", force: true },
      mockContext,
    );
    expect(JSON.parse(forced).success).toBe(true);
  });

  it("refuses a caller-supplied merged_commit with no recorded merge ref", async () => {
    if (!testDir) return;

    const taskId = "bd-unproven-merge";
    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: taskId, start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    writeFileSync(join(worktree_path, "unmerged.ts"), "export const unmerged = true;\n");
    await Bun.$`git add .`.cwd(worktree_path).quiet();
    await Bun.$`git commit -m "Unmerged work"`.cwd(worktree_path).quiet();
    const head = await getHeadCommit(worktree_path);

    const result = await swarm_worktree_cleanup.execute(
      { project_path: testDir, task_id: taskId, merged_commit: head },
      mockContext,
    );
    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(false);
    expect(parsed.error_code).toBe("merge_proof_unverified");
    expect(existsSync(worktree_path)).toBe(true);
  });

  it("refuses cleanup_all without force", async () => {
    if (!testDir) return;

    await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-guard-all-force", start_commit: startCommit },
      mockContext,
    );

    const result = await swarm_worktree_cleanup.execute(
      { project_path: testDir, cleanup_all: true },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(false);
    expect(parsed.error_code).toBe("cleanup_all_requires_force");
    expect(parsed.error).toMatch(/force/i);

    const listResult = await swarm_worktree_list.execute(
      { project_path: testDir },
      mockContext,
    );
    expect(JSON.parse(listResult).count).toBe(1);
  });

  it("refuses cleanup_all when a dirty worktree has no checkpoint", async () => {
    if (!testDir) return;

    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-guard-all-dirty", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    writeFileSync(join(worktree_path, "wip.txt"), "uncommitted work\n");

    const result = await swarm_worktree_cleanup.execute(
      { project_path: testDir, cleanup_all: true, force: true },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(false);
    expect(parsed.error_code).toBe("checkpoint_required");
    expect(parsed.blocked).toHaveLength(1);
    expect(existsSync(worktree_path)).toBe(true);
  });

  it("refuses to remove a worktree with unmerged commits", async () => {
    if (!testDir) return;

    const taskId = "bd-guard-unmerged";
    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: taskId, start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    writeFileSync(join(worktree_path, "unmerged.ts"), "export const u = 1;\n");
    await Bun.$`git add .`.cwd(worktree_path).quiet();
    await Bun.$`git commit -m "Unmerged"`.cwd(worktree_path).quiet();

    const refused = await swarm_worktree_cleanup.execute(
      { project_path: testDir, task_id: taskId },
      mockContext,
    );
    const refusedParsed = JSON.parse(refused);
    expect(refusedParsed.success).toBe(false);
    expect(refusedParsed.error_code).toBe("unmerged_commits");
    expect(existsSync(worktree_path)).toBe(true);

    await swarm_worktree_checkpoint.execute(
      { project_path: testDir, task_id: taskId },
      mockContext,
    );
    const allowed = await swarm_worktree_cleanup.execute(
      { project_path: testDir, task_id: taskId },
      mockContext,
    );
    expect(JSON.parse(allowed).success).toBe(true);
  });

  it("refuses cleanup_all when a clean worktree has unmerged commits", async () => {
    if (!testDir) return;

    const taskId = "bd-guard-all-unmerged";
    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: taskId, start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    writeFileSync(join(worktree_path, "unmerged.ts"), "export const u = 2;\n");
    await Bun.$`git add .`.cwd(worktree_path).quiet();
    await Bun.$`git commit -m "Unmerged"`.cwd(worktree_path).quiet();

    const refused = await swarm_worktree_cleanup.execute(
      { project_path: testDir, cleanup_all: true, force: true },
      mockContext,
    );
    const refusedParsed = JSON.parse(refused);
    expect(refusedParsed.success).toBe(false);
    expect(refusedParsed.error_code).toBe("unmerged_commits");
    expect(refusedParsed.blocked).toHaveLength(1);
    expect(refusedParsed.blocked[0].task_id).toBe(taskId);
    expect(existsSync(worktree_path)).toBe(true);

    const checkpointResult = await swarm_worktree_checkpoint.execute(
      { project_path: testDir, task_id: taskId },
      mockContext,
    );
    expect(JSON.parse(checkpointResult).success).toBe(true);

    const allowed = await swarm_worktree_cleanup.execute(
      { project_path: testDir, cleanup_all: true, force: true },
      mockContext,
    );
    expect(JSON.parse(allowed).success).toBe(true);
  });

  it("keeps refusing cleanup_all when the checkpoint predates new commits", async () => {
    if (!testDir) return;

    const taskId = "bd-guard-all-stale";
    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: taskId, start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);

    // Checkpoint the start point, then advance the worktree past it.
    await swarm_worktree_checkpoint.execute(
      { project_path: testDir, task_id: taskId },
      mockContext,
    );
    writeFileSync(join(worktree_path, "later.ts"), "export const l = 1;\n");
    await Bun.$`git add .`.cwd(worktree_path).quiet();
    await Bun.$`git commit -m "After checkpoint"`.cwd(worktree_path).quiet();

    const refused = await swarm_worktree_cleanup.execute(
      { project_path: testDir, cleanup_all: true, force: true },
      mockContext,
    );
    const refusedParsed = JSON.parse(refused);
    expect(refusedParsed.success).toBe(false);
    expect(refusedParsed.error_code).toBe("unmerged_commits");
    expect(existsSync(worktree_path)).toBe(true);

    // A fresh checkpoint covers the current state and unlocks removal.
    await swarm_worktree_checkpoint.execute(
      { project_path: testDir, task_id: taskId, attempt: 2 },
      mockContext,
    );
    const allowed = await swarm_worktree_cleanup.execute(
      { project_path: testDir, cleanup_all: true, force: true },
      mockContext,
    );
    expect(JSON.parse(allowed).success).toBe(true);
  });

  it("removes all worktrees when dirty worktrees are checkpointed", async () => {
    if (!testDir) return;

    for (const taskId of ["bd-guard-all-ckpt-1", "bd-guard-all-ckpt-2"]) {
      const createResult = await swarm_worktree_create.execute(
        { project_path: testDir, task_id: taskId, start_commit: startCommit },
        mockContext,
      );
      const { worktree_path } = JSON.parse(createResult);
      writeFileSync(join(worktree_path, "wip.txt"), "uncommitted work\n");
      await swarm_worktree_checkpoint.execute(
        { project_path: testDir, task_id: taskId },
        mockContext,
      );
    }

    const result = await swarm_worktree_cleanup.execute(
      { project_path: testDir, cleanup_all: true, force: true },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.removed_count).toBe(2);
  });
});

// ============================================================================
// swarm_worktree_merge Tests
// ============================================================================

describe("swarm_worktree_merge", () => {
  afterEach(async () => {
    if (!testDir) return;
    await forceRemoveAllWorktrees(testDir);
    await seedCheckpointRef(testDir, "merge-teardown");
    await resetToStartCommit(testDir, startCommit, { confirm: true });
  });

  it("cherry-picks commits from worktree to main", async () => {
    if (!testDir) return;

    // Create worktree
    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-merge-test", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);

    // Make a commit in the worktree
    writeFileSync(join(worktree_path, "new-file.ts"), "export const x = 1;\n");
    await Bun.$`git add .`.cwd(worktree_path).quiet();
    await Bun.$`git commit -m "Add new-file.ts"`.cwd(worktree_path).quiet();
    const worktreeHead = await getHeadCommit(worktree_path);

    // Merge back
    const result = await swarm_worktree_merge.execute(
      { project_path: testDir, task_id: "bd-merge-test", start_commit: startCommit },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.merged_commit).toBe(worktreeHead);

    // Verify file exists in main repo
    expect(existsSync(join(testDir, "new-file.ts"))).toBe(true);
  });

  it("refuses to merge a dirty worktree and points to checkpoint", async () => {
    if (!testDir) return;

    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-merge-dirty", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    writeFileSync(join(worktree_path, "uncommitted.ts"), "export const y = 2;\n");

    const result = await swarm_worktree_merge.execute(
      { project_path: testDir, task_id: "bd-merge-dirty", start_commit: startCommit },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(false);
    expect(parsed.error_code).toBe("worktree_dirty");
    expect(parsed.error).toMatch(/checkpoint/i);
  });

  it("returns merged_ref_write_failed if update-ref cannot persist the proof", async () => {
    if (!testDir) return;

    const taskId = "bd-merge-ref-lock";
    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: taskId, start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);
    writeFileSync(join(worktree_path, "merge-ref-work.ts"), "export const mergedRefWork = true;\n");
    await Bun.$`git add .`.cwd(worktree_path).quiet();
    await Bun.$`git commit -m "Merge ref work"`.cwd(worktree_path).quiet();

    const lockDir = join(testDir, ".git/refs/swarmx/merged");
    mkdirSync(lockDir, { recursive: true });
    const lockPath = join(lockDir, `${taskId}.lock`);
    writeFileSync(lockPath, "lock");

    const result = await swarm_worktree_merge.execute(
      { project_path: testDir, task_id: taskId, start_commit: startCommit },
      mockContext,
    );
    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(false);
    expect(parsed.error_code).toBe("merged_ref_write_failed");
    expect(parsed.merged_commit).toMatch(/^[a-f0-9]{40}$/);

    rmSync(lockPath, { force: true });
  });

  it("refuses cleanup when the worktree advanced past the merged commit", async () => {
    if (!testDir) return;

    const createResult = await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-merge-advanced", start_commit: startCommit },
      mockContext,
    );
    const { worktree_path } = JSON.parse(createResult);

    writeFileSync(join(worktree_path, "first.ts"), "export const a = 1;\n");
    await Bun.$`git add .`.cwd(worktree_path).quiet();
    await Bun.$`git commit -m "First"`.cwd(worktree_path).quiet();

    const mergeResult = await swarm_worktree_merge.execute(
      { project_path: testDir, task_id: "bd-merge-advanced", start_commit: startCommit },
      mockContext,
    );
    const { merged_commit } = JSON.parse(mergeResult);

    // More work after the merge
    writeFileSync(join(worktree_path, "second.ts"), "export const b = 2;\n");
    await Bun.$`git add .`.cwd(worktree_path).quiet();
    await Bun.$`git commit -m "Second"`.cwd(worktree_path).quiet();

    const refused = await swarm_worktree_cleanup.execute(
      {
        project_path: testDir,
        task_id: "bd-merge-advanced",
        merged_commit,
      },
      mockContext,
    );

    const refusedParsed = JSON.parse(refused);
    expect(refusedParsed.success).toBe(false);
    expect(refusedParsed.error_code).toBe("head_mismatch");
    expect(existsSync(worktree_path)).toBe(true);

    // Checkpoint makes the destructive operation explicit
    await swarm_worktree_checkpoint.execute(
      {
        project_path: testDir,
        task_id: "bd-merge-advanced",
        cell: "cell-merge-advanced",
      },
      mockContext,
    );

    const allowed = await swarm_worktree_cleanup.execute(
      {
        project_path: testDir,
        task_id: "bd-merge-advanced",
        checkpoint_cell: "cell-merge-advanced",
      },
      mockContext,
    );
    expect(JSON.parse(allowed).success).toBe(true);
  });

  it("returns error if worktree has no commits", async () => {
    if (!testDir) return;

    // Create worktree but don't commit anything
    await swarm_worktree_create.execute(
      { project_path: testDir, task_id: "bd-no-commits", start_commit: startCommit },
      mockContext,
    );

    const result = await swarm_worktree_merge.execute(
      { project_path: testDir, task_id: "bd-no-commits", start_commit: startCommit },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(false);
    expect(parsed.error).toContain("no commits");
  });

  it("returns error if worktree doesn't exist", async () => {
    if (!testDir) return;

    const result = await swarm_worktree_merge.execute(
      { project_path: testDir, task_id: "bd-nonexistent" },
      mockContext,
    );

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(false);
    expect(parsed.error).toContain("not found");
  });
});

// ============================================================================
// resetToStartCommit Tests
// ============================================================================

describe("resetToStartCommit", () => {
  afterEach(async () => {
    if (!testDir) return;
    await forceRemoveAllWorktrees(testDir);
    await seedCheckpointRef(testDir, "reset-teardown");
    await resetToStartCommit(testDir, startCommit, { confirm: true });
  });

  it("requires confirm:true", async () => {
    if (!testDir) return;

    const result = await resetToStartCommit(testDir, startCommit);

    expect(result.success).toBe(false);
    expect(result.error_code).toBe("confirm_required");
    expect(result.error).toMatch(/confirm/i);
  });

  it("requires a prior checkpoint", async () => {
    if (!testDir) return;

    const result = await resetToStartCommit(testDir, startCommit, {
      confirm: true,
      checkpointCell: "cell-never-checkpointed",
    });

    expect(result.success).toBe(false);
    expect(result.error_code).toBe("checkpoint_required");
    expect(result.error).toMatch(/checkpoint/i);
  });

  it("resets main branch to start commit after confirm and checkpoint", async () => {
    if (!testDir) return;

    // Make a new commit
    writeFileSync(join(testDir, "temp-file.txt"), "temporary");
    await Bun.$`git add .`.cwd(testDir).quiet();
    await Bun.$`git commit -m "Temporary commit"`.cwd(testDir).quiet();

    // Verify we're ahead
    const currentCommit = await getHeadCommit(testDir);
    expect(currentCommit).not.toBe(startCommit);

    // A checkpoint is required before the destructive reset
    const checkpointRef = await seedCheckpointRef(testDir, "cell-reset-ok");

    // Reset
    const result = await resetToStartCommit(testDir, startCommit, {
      confirm: true,
      checkpointCell: "cell-reset-ok",
    });
    expect(result.success).toBe(true);
    expect(result.checkpoint_ref).toBe(checkpointRef);

    // Verify we're back
    const afterReset = await getHeadCommit(testDir);
    expect(afterReset).toBe(startCommit);

    // Verify temp file is gone
    expect(existsSync(join(testDir, "temp-file.txt"))).toBe(false);
  });
});
