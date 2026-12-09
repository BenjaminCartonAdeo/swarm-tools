import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { isSwarmWorkerAgentID } from "../roster";
import { selectMissionSummary, selectReadyCells } from "../state";
import {
  LocalToolError,
  type DispatchAttempt,
  type MissionAudit,
  type MissionCellSnapshot,
  type MissionState,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
} from "../types";
import {
  acquireWorkUnitLock,
  CLEANUP_LOCK_STALE_MS,
  cleanupLockName,
  releaseWorkUnitLock,
} from "../workunit/locks";
import { getMission, listUnits } from "../workunit/mission";
import { projectMission } from "../workunit/projection";
import type { Mission, WorkUnit } from "../workunit/schema";
import { requireStringInput } from "./errors";
import {
  LIVE_UNIT_STATES,
  canonicalProjectRoot,
  isLiveMission,
  nativeOrphanCandidates,
  requireNoActiveProjectMission,
  requireNoActiveTaskAttempt,
  requireWorkUnitRuntime,
  resolveProjectID,
  resolveSessionID,
  runToolForSession,
  validateProjectRoot,
} from "./runtime";

/** Display-only ledger view of a WorkUnit (never persisted). */
function unitAttempt(mission: Mission, unit: WorkUnit): DispatchAttempt {
  const status: DispatchAttempt["status"] = unit.state === "DONE"
    ? "succeeded"
    : LIVE_UNIT_STATES.has(unit.state)
      ? "pending"
      : unit.state === "FAILED" || unit.state === "REJECTED" ? "failed" : "aborted";
  return {
    callID: unit.call_id,
    missionID: mission.mission_id,
    sessionID: mission.session_id,
    cellID: unit.cell_id ?? "",
    ...(mission.epic_id === null ? {} : { epicID: mission.epic_id }),
    agent: unit.worker_agent ?? "",
    status,
    ts: new Date(unit.created_at).toISOString(),
    ...(unit.worker_session === null ? {} : { workerSessionID: unit.worker_session }),
    ...(unit.state === "REVOKED" ? { revokedAt: new Date(unit.updated_at).toISOString() } : {}),
  };
}
export async function runRepoInventory(
  runtime: SwarmxRuntime,
  _context: ToolExecuteContextLike,
): Promise<ToolExecuteResult> {
  const root = await canonicalProjectRoot("swarm_repo_inventory", runtime);
  const result = Bun.spawnSync(["git", "ls-files"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new LocalToolError(
      "swarm_repo_inventory",
      "runtime_unavailable",
      `git ls-files failed in ${root}: ${result.stderr.toString().trim()}`,
    );
  }
  const files = result.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const byTopLevel: Record<string, number> = {};
  const byExtension: Record<string, number> = {};
  for (const file of files) {
    const top = file.includes("/") ? file.slice(0, file.indexOf("/")) : ".";
    byTopLevel[top] = (byTopLevel[top] ?? 0) + 1;
    const dot = file.lastIndexOf(".");
    const ext = dot >= 0 ? file.slice(dot + 1) : "(none)";
    byExtension[ext] = (byExtension[ext] ?? 0) + 1;
  }
  const top = Object.entries(byTopLevel)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, count]) => `${name}: ${count}`)
    .join(", ");
  return {
    output: {
      root,
      total: files.length,
      byTopLevel,
      byExtension,
      files: files.slice(0, 500),
    },
    content: `${files.length} tracked files. Top directories: ${top}.`,
  };
}

export async function runPreflight(
  runtime: SwarmxRuntime,
  input: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const root = await canonicalProjectRoot("swarm_preflight", runtime);
  const nodeModulesAvailable = existsSync(resolve(root, "node_modules"));
  const testRunner = Bun.spawnSync(["bun", "test", "--help"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  const remote = Bun.spawnSync(["git", "ls-remote", "origin"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  const gh = Bun.spawnSync(["gh", "--version"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  const status = Bun.spawnSync(["git", "status", "--porcelain"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  const statusLines = status.stdout.toString().split("\n").filter((line) => line.length > 0);
  const changedFiles = statusLines.map((line) => line.slice(3));
  const untrackedFiles = statusLines.filter((line) => line.startsWith("??")).map((line) => line.slice(3));
  const clean = status.exitCode === 0 && changedFiles.length === 0;
  const dirtyReason = typeof input.dirty_reason === "string" ? input.dirty_reason.trim() : "";
  const dirtyAudited = input.allow_dirty === true && dirtyReason.length > 0;
  const testRunnerOk = testRunner.exitCode === 0;
  const remoteOk = remote.exitCode === 0;
  const ghOk = gh.exitCode === 0;
  const checks = [
    {
      name: "node_modules",
      ok: nodeModulesAvailable,
      detail: nodeModulesAvailable ? `found in ${root}` : `missing ${resolve(root, "node_modules")}`,
    },
    {
      name: "test runner",
      ok: testRunnerOk,
      detail: testRunnerOk
        ? "Bun test runner is available"
        : testRunner.stderr.toString().trim() || "Bun test runner is unavailable",
    },
    {
      name: "git remote",
      ok: remoteOk,
      detail: remoteOk
        ? "origin is accessible"
        : remote.stderr.toString().trim() || "git ls-remote origin failed",
    },
    {
      name: "gh CLI",
      ok: ghOk,
      detail: ghOk ? gh.stdout.toString().split("\n")[0]!.trim() : gh.stderr.toString().trim() || "gh is unavailable",
    },
    {
      name: "working tree",
      ok: clean || dirtyAudited,
      detail: clean
        ? "clean"
        : dirtyAudited
          ? `dirty tree accepted after audit: ${dirtyReason}`
          : `${changedFiles.length} changed file(s); audit them or clean the tree before retrying`,
    },
  ];
  const ok = checks.every((check) => check.ok);
  return {
    output: {
      ok,
      checks,
      working_tree: {
        clean,
        changed_files: changedFiles,
        untracked_files: untrackedFiles,
        audited: dirtyAudited,
        ...(dirtyAudited ? { audit_reason: dirtyReason } : {}),
      },
    },
    content: checks.map((check) => `${check.ok ? "PASS" : "FAIL"} ${check.name}: ${check.detail}`).join("\n"),
  };
}

export async function runProbe(
  runtime: SwarmxRuntime,
  args: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const root = await canonicalProjectRoot("swarm_probe", runtime);
  const command = String(args.command ?? "");
  if (command.length === 0) {
    throw new LocalToolError("swarm_probe", "invalid_input", "command must be non-empty");
  }
  const result = Bun.spawnSync(["sh", "-c", command], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const stdout = result.stdout.toString().trim();
  const stderr = result.stderr.toString().trim();
  const ok = result.exitCode === 0;
  return {
    output: { ok, exit_code: result.exitCode, stdout, stderr },
    content: `probe exit=${result.exitCode}\\n${stdout}${stderr ? "\\n" + stderr : ""}`.trim(),
  };
}

/** Read-only native audit: attempts derive from units; orphans are counted, never repaired. */
async function nativeAudit(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  native: NonNullable<SwarmxRuntime["workUnit"]>,
): Promise<{ result: MissionAudit; sessionID: string; mission: MissionState | undefined; cells: MissionCellSnapshot[] }> {
  const tool = "swarm_agent_audit";
  const projectID = resolveProjectID(runtime);
  const sessionID = resolveSessionID(runtime, context);
  if (projectID === undefined) throw new LocalToolError(tool, "runtime_unavailable", "project id is not wired");
  if (sessionID === undefined) throw new LocalToolError(tool, "runtime_unavailable", "no session id in the tool context");
  const row = await getMission(native.db, projectID, sessionID);
  if (row === null) {
    return { result: { active: false, attempts: [], pendingOrphans: 0 }, sessionID, mission: undefined, cells: [] };
  }
  const units = await listUnits(native.db, row.id);
  const mission = projectMission({ mission: row, units, assignments: [] });
  const result: MissionAudit = {
    active: mission.active,
    mode: mission.mode,
    budget: mission.budget,
    counts: mission.counts,
    attempts: units.map((unit) => unitAttempt(row, unit)),
    pendingOrphans: nativeOrphanCandidates(runtime, units).length,
    ...(mission.consolidation === undefined ? {} : { consolidation: mission.consolidation }),
  };
  const cells = isLiveMission(row) ? await native.store.loadCells(projectID, sessionID) : [];
  return { result, sessionID, mission, cells };
}

export async function runAgentAudit(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
): Promise<ToolExecuteResult> {
  let result: MissionAudit;
  let sessionID: string;
  let mission: MissionState | undefined;
  let cells: MissionCellSnapshot[];
  ({ result, sessionID, mission, cells } = await nativeAudit(
    runtime,
    context,
    requireWorkUnitRuntime("swarm_agent_audit", runtime),
  ));
  const summary = selectMissionSummary(mission);
  const readyCells = selectReadyCells(cells);
  const workerSpawns = result.attempts.filter((attempt) => isSwarmWorkerAgentID(attempt.agent)).length;
  const spawns = result.counts?.spawns ?? 0;
  const workerShare = spawns > 0 ? workerSpawns / spawns : 0;
  const consolidation = result.consolidation;
  const lines = [
    result.active
      ? `Mission active — mode=${result.mode} spawns=${spawns}`
      : "No active mission for this session.",
    `cells: ${cells.length} (ready ${readyCells.length})`,
    `swarm-worker spawns: ${workerSpawns} (${Math.round(workerShare * 100)}%)`,
    `attempts: ${result.attempts.length}, pending orphan candidates: ${result.pendingOrphans}`,
    ...(consolidation === undefined
      ? []
      : [
          `consolidation: ${consolidation.status} — cell ${consolidation.cellID}${consolidation.status === "completed" ? "" : " (dispatch the prompt, then mark it completed)"}`,
        ]),
  ];
  return {
    output: {
      ...result,
      sessionID,
      summary: summary ?? null,
      cells,
      readyCells,
      workerSpawns,
      workerShare,
      // Projected shape so the coordinator sees only what it must act on.
      consolidation:
        consolidation === undefined
          ? null
          : {
              status: consolidation.status,
              cellID: consolidation.cellID,
              epicID: consolidation.epicID,
              ...(consolidation.prompt === undefined ? {} : { prompt: consolidation.prompt }),
            },
    },
    content: lines.join("\n"),
  };
}
export async function runWorktreeCleanup(
  runtime: SwarmxRuntime,
  args: Record<string, unknown>,
  sessionID: string,
  backendName: string,
): Promise<ToolExecuteResult> {
  const projectID = resolveProjectID(runtime);
  const native = runtime.workUnit;
  if (native === undefined || projectID === undefined) {
    throw new LocalToolError(
      "swarm_worktree_cleanup",
      "runtime_unavailable",
      "mission storage is not wired",
    );
  }
  const normalized: Record<string, unknown> = {
    ...args,
    project_path: await validateProjectRoot(runtime, "swarm_worktree_cleanup", args.project_path),
  };
  const claimTaskID =
    normalized.cleanup_all === true
      ? "*"
      : requireStringInput("swarm_worktree_cleanup", normalized, "task_id");
  // The SQL cleanup lock (held until `finally`) blocks every project dispatch.
  const lockToken = randomUUID();
  const acquired = await acquireWorkUnitLock(native.db, {
    name: cleanupLockName(projectID),
    token: lockToken,
    ownerSession: sessionID,
    now: Date.now(),
    staleAfterMs: CLEANUP_LOCK_STALE_MS,
  });
  if (!acquired.acquired) {
    throw new LocalToolError("swarm_worktree_cleanup", "conflict", "another worktree cleanup is already in progress");
  }
  try {
    if (normalized.cleanup_all === true) {
      await requireNoActiveProjectMission(runtime, "swarm_worktree_cleanup");
    } else {
      await requireNoActiveTaskAttempt(runtime, "swarm_worktree_cleanup", claimTaskID);
    }
    return { output: await runToolForSession(runtime, backendName, normalized, sessionID, 120_000) };
  } finally {
    await releaseWorkUnitLock(native.db, {
      name: cleanupLockName(projectID),
      token: lockToken,
      fence: acquired.fence,
    }).catch(() => false);
  }
}
