import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

import { redact } from "../cli/redact";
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
  requireNoActiveScan,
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
  const stdout = redact(result.stdout.toString().trim());
  const stderr = redact(result.stderr.toString().trim());
  const ok = result.exitCode === 0;
  return {
    output: { ok, exit_code: result.exitCode, stdout, stderr },
    content: `probe exit=${result.exitCode}\\n${stdout}${stderr ? "\\n" + stderr : ""}`.trim(),
  };
}

/**
 * Version sources inspected by the read-only doctor handshake.
 *
 * Pairs are compared only when both sides are known:
 * `cli` ↔ `cliPackage`, `installed` ↔ `plugin`, `swarmMailResolved` ↔ `swarmMailDeclared`.
 */
export interface DoctorVersionSet {
  /** Version of the swarmx plugin package executing this code. */
  plugin?: string;
  /** Version printed by `swarm --version`. */
  cli?: string;
  /** Version declared by the package that ships the `swarm` CLI. */
  cliPackage?: string;
  /** Version recorded by the installed assets manifest (`.swarmx/manifest.json`). */
  installed?: string;
  /** swarm-mail version declared in the workspace. */
  swarmMailDeclared?: string;
  /** swarm-mail version resolved by the running process. */
  swarmMailResolved?: string;
}

/** One version mismatch found by the doctor handshake. */
export interface DoctorDrift {
  component: "cli" | "installed-assets" | "swarm-mail";
  expected: string;
  found: string;
  hint: string;
}

/** Read-only verdict of the plugin/CLI version handshake. */
export interface DoctorReport {
  ok: boolean;
  drift: DoctorDrift[];
  unknown: string[];
  nextSteps: string[];
}

interface PackageManifest {
  name?: unknown;
  version?: unknown;
}

/** Reads `{ name, version }` from a package.json, or undefined when absent/malformed. */
function readPackageManifest(path: string): { name: string; version: string } | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as PackageManifest;
    if (
      typeof parsed.name === "string" &&
      parsed.name.length > 0 &&
      typeof parsed.version === "string" &&
      parsed.version.length > 0
    ) {
      return { name: parsed.name, version: parsed.version };
    }
  } catch {
    // swarmx: intentional-swallow an unreadable package.json is simply not a version source
  }
  return undefined;
}

/**
 * Collects every package version declared in the workspace.
 *
 * Reads the root package.json and `packages/<dir>/package.json` only — no
 * dependency tree walk, no install, no write.
 *
 * @param root - canonical workspace root.
 * @returns Package name → declared version, in filesystem order.
 */
export function collectWorkspaceVersions(root: string): Record<string, string> {
  const versions: Record<string, string> = {};
  const manifests = [join(root, "package.json")];
  const packagesDir = join(root, "packages");
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) manifests.push(join(packagesDir, entry.name, "package.json"));
    }
  }
  for (const manifest of manifests) {
    const pkg = readPackageManifest(manifest);
    if (pkg !== undefined) versions[pkg.name] = pkg.version;
  }
  return versions;
}

/** Version of the package containing this module (installed runtime fallback). */
function ownPackageVersion(): string | undefined {
  let dir = import.meta.dir;
  for (let depth = 0; depth < 5; depth += 1) {
    const pkg = readPackageManifest(join(dir, "package.json"));
    if (pkg !== undefined) return pkg.version;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** Version recorded by the installed assets manifest, when a target is given. */
function readInstalledVersion(target: string | undefined): string | undefined {
  if (target === undefined) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(target, ".swarmx", "manifest.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof parsed.version === "string" && parsed.version.length > 0 ? parsed.version : undefined;
  } catch {
    // swarmx: intentional-swallow a missing manifest means "not installed here"
    return undefined;
  }
}

/** Version of a dependency as resolved by the running process (installed runtime). */
function resolveRuntimePackageVersion(name: string): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    let dir = dirname(require.resolve(name));
    for (let depth = 0; depth < 6; depth += 1) {
      const pkg = readPackageManifest(join(dir, "package.json"));
      if (pkg?.name === name) return pkg.version;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // swarmx: intentional-swallow the dependency is not installed next to this runtime
  }
  return undefined;
}

/** Reads `swarm --version` through the optional CLI runner seam. */
async function readCliVersion(runtime: SwarmxRuntime): Promise<string | undefined> {
  const candidate = (runtime as SwarmxRuntime & { version?: unknown }).version;
  if (typeof candidate !== "function") return undefined;
  try {
    const version = await (candidate as () => Promise<unknown>).call(runtime);
    return typeof version === "string" && version.trim().length > 0 ? version.trim() : undefined;
  } catch {
    // swarmx: intentional-swallow a missing/broken CLI is reported as unknown, never fatal
    return undefined;
  }
}

/** Normalizes the `runtime_versions` override map (tests / installed runtime probes). */
function asVersionOverrides(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const overrides: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string" && entry.length > 0) overrides[key] = entry;
  }
  return overrides;
}

/**
 * Compares the plugin/CLI/installed/swarm-mail versions.
 *
 * Missing pairs land in `unknown` (never in `drift`): a version that cannot be
 * determined is not evidence of drift. Each mismatch carries an actionable hint.
 *
 * @param versions - version sources gathered by {@link runDoctor}.
 * @returns Drift entries, unknown components and deduplicated next steps.
 */
export function assessVersionHandshake(versions: DoctorVersionSet): DoctorReport {
  const drift: DoctorDrift[] = [];
  const unknown: string[] = [];
  const nextSteps: string[] = [];
  const compare = (
    component: DoctorDrift["component"],
    expected: string | undefined,
    found: string | undefined,
    hint: string,
  ): void => {
    if (expected === undefined || found === undefined) {
      unknown.push(component);
      return;
    }
    if (expected === found) return;
    drift.push({ component, expected, found, hint });
    if (!nextSteps.includes(hint)) nextSteps.push(hint);
  };
  compare(
    "cli",
    versions.cliPackage,
    versions.cli,
    "Reinstall the plugin so the `swarm` CLI matches its package: `swarmx upgrade --target <dir>`.",
  );
  compare(
    "installed-assets",
    versions.plugin,
    versions.installed,
    "Installed swarmx assets are stale: run `swarmx upgrade --target <dir>` and restart the host.",
  );
  compare(
    "swarm-mail",
    versions.swarmMailDeclared,
    versions.swarmMailResolved,
    "The running swarm-mail differs from the workspace package, so DB schema/reason strings may be missing: reinstall dependencies (`bun install`), restart the host, then retry the mission.",
  );
  return { ok: drift.length === 0, drift, unknown, nextSteps };
}

/**
 * Read-only doctor: reports the plugin/CLI version handshake and flags drift.
 *
 * Gathers the workspace package versions, the `swarm --version` output (when
 * the runtime exposes the CLI runner), the installed assets manifest version
 * (`args.target`) and the resolved swarm-mail version. Performs no write.
 *
 * @param runtime - execution boundary; only `projectPath` and the optional `version` seam are read.
 * @param args - optional `project_path`, `target` (installed `.opencode` dir) and
 *   `runtime_versions` (name → version override for the running process).
 * @returns The {@link DoctorReport} plus the raw versions, and a human summary.
 */
export async function runDoctor(
  runtime: SwarmxRuntime,
  args: Record<string, unknown> = {},
): Promise<ToolExecuteResult> {
  const root =
    typeof args.project_path === "string"
      ? await validateProjectRoot(runtime, "swarm_doctor", args.project_path)
      : await canonicalProjectRoot("swarm_doctor", runtime);
  const packages = collectWorkspaceVersions(root);
  const plugin = packages.swarmx ?? packages["@benjamin/swarmx"] ?? ownPackageVersion();
  const cli = await readCliVersion(runtime);
  const installed = readInstalledVersion(typeof args.target === "string" ? args.target : undefined);
  const overrides = asVersionOverrides(args.runtime_versions);
  const swarmMailResolved = overrides["swarm-mail"] ?? resolveRuntimePackageVersion("swarm-mail");
  const versions: DoctorVersionSet = {
    ...(plugin === undefined ? {} : { plugin }),
    ...(cli === undefined ? {} : { cli }),
    ...(packages["opencode-swarm-plugin"] === undefined
      ? {}
      : { cliPackage: packages["opencode-swarm-plugin"] }),
    ...(installed === undefined ? {} : { installed }),
    ...(packages["swarm-mail"] === undefined ? {} : { swarmMailDeclared: packages["swarm-mail"] }),
    ...(swarmMailResolved === undefined ? {} : { swarmMailResolved }),
  };
  const report = assessVersionHandshake(versions);
  const lines = [
    `plugin: ${versions.plugin ?? "unknown"}`,
    `cli: ${versions.cli ?? "unknown"}${versions.cliPackage === undefined ? "" : ` (package ${versions.cliPackage})`}`,
    `installed assets: ${versions.installed ?? "unknown"}`,
    `swarm-mail: runtime ${versions.swarmMailResolved ?? "unknown"} / package ${versions.swarmMailDeclared ?? "unknown"}`,
    report.ok ? "drift: none" : `drift: ${report.drift.length} mismatch(es)`,
    ...report.drift.map(
      (entry) => `DRIFT ${entry.component}: found ${entry.found}, expected ${entry.expected}`,
    ),
    ...report.unknown.map((component) => `UNKNOWN ${component}: version could not be determined`),
    ...report.nextSteps.map((step) => `NEXT: ${step}`),
  ];
  const redactedReport: DoctorReport = {
    ...report,
    drift: report.drift.map((entry) => ({ ...entry, hint: redact(entry.hint) })),
    nextSteps: report.nextSteps.map(redact),
  };
  return {
    output: { ...redactedReport, versions, root },
    content: redact(lines.join("\n")),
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
      await requireNoActiveScan(runtime, "swarm_worktree_cleanup");
    } else {
      await requireNoActiveScan(runtime, "swarm_worktree_cleanup", claimTaskID);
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
