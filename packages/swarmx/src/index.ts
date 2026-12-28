/**
 * swarmx — OpenCode V2 plugin entry point.
 *
 * Registers the full tool catalogue (Task 3) and wires the mission runtime:
 *
 *   - `execute.before` → dispatch gate (throws to refuse a `subagent` call);
 *   - `execute.after`  → idempotent ledger settlement (never throws);
 *   - `compaction`     → bounded factual summary pushed on `event.system`
 *     (never `event.result`, so the host model compaction still runs).
 *
 * Outside an active mission every hook is a pure no-op.
 */
import { Plugin } from "@opencode/plugin";

import { registerTools } from "./catalog";
import { createSwarmCliRunner } from "./cli";
import { drainOpenMissionEffects } from "./workunit/startup-drain";
import type { SetupWorkUnitRuntimeOptions } from "./workunit/ports";

export {
  consumePendingDowngrade,
  createWorkUnitEffectPorts,
  isProcessAlive,
  resolveHostIdentity,
  setupWorkUnitRuntime,
} from "./workunit/ports";
export type { SetupWorkUnitRuntimeOptions, WorkUnitRuntime } from "./workunit/ports";
export { createWorkUnitMissionStore, DerivedFieldWriteError } from "./workunit/mission-store-adapter";
export { createMissionCommands, type MissionActor, type MissionCommands } from "./workunit/commands";
export { isSwarmCliToolCommand } from "./hooks/shell-command";

import { COMPACTION_HOOK_NAME } from "./compaction";
import { renewWorkerLeaseForSession, syncWorkspace } from "./tools/runtime";
import {
  WorkspaceResolver,
  createSessionWorkspaceScope,
  recordWorkspacePath as persistWorkspacePath,
} from "./workspace";
import { resolveWorkerProtocol } from "./roster";
import { DEFAULT_WORKER_PROTOCOL } from "./worker-protocol-default";
import { createDatabaseSessionEventAppend, createLedgerSessionEventSink, createSessionEventWriter, emitDecision } from "./session-events";
import { classifyFailure } from "./workunit/failure-class.js";
import { findLiveUnitByWorkerSession } from "./workunit/store/unit.js";
import { getMissionByPk } from "./workunit/store.js";
import { TOKEN_PRESSURE_HOOK_NAME, createTokenWatchdog } from "./token-watchdog";
import { environmentName, extractCellMarker } from "./dispatch";
import {
  createMissionStateStore,
  createTombstoneGuardedStorage,
  type MissionStorageLike,
  createLegacyLifecycleStore,
} from "./state";
import type { DispatchAgentList, SwarmxRuntime, ToolContextLike } from "./types";
import { getSwarmMailDatabaseAdapter, type DatabaseAdapter } from "swarm-mail";
import { consumePendingDowngrade, setupWorkUnitRuntime, type WorkUnitRuntime } from "./workunit/ports";
import { logSwallowed } from "./log";
import { createBuildLockGuards } from "./hooks/build-lock";
import { createDispatchHooks } from "./hooks/dispatch-hooks";
import { evaluatePermission } from "./hooks/permission";
import { pushCompactionContribution } from "./hooks/compaction";
import { pushTokenPressureNotice } from "./hooks/token-watchdog";

/** Optional seams, used by tests to prove the compaction hook calls no CLI. */
export interface SwarmxPluginOverrides {
  /**
   * Runtime overrides merged over the production runtime (CLI runner, roster,
   * store, project/session identity). The store/project bindings stay
   * authoritative for the compaction path, which reads them directly.
   */
  readonly runtime?: Partial<SwarmxRuntime>;
  /**
   * WorkUnit DB resolver. Defaults to the canonical `getSwarmMailDatabaseAdapter()`
   * (in-memory under tests via the `SWARM_DB_PATH=:memory:` preload).
   */
  readonly workUnitDatabase?: () => Promise<DatabaseAdapter>;
  /** Test seam: observes WorkUnit setup steps in order. */
  readonly workUnitTrace?: (step: string) => void;
  /** Test seam: overrides the effect ports used by the startup drain. */
  readonly workUnitEffectPorts?: NonNullable<SetupWorkUnitRuntimeOptions["effectPorts"]>;
}

/** True when the caller explicitly chose the lifecycle backend (legacy tests pass `workUnit: undefined`). */
function hasExplicitWorkUnit(runtime: Partial<SwarmxRuntime> | undefined): boolean {
  return runtime !== undefined && Object.prototype.hasOwnProperty.call(runtime, "workUnit");
}

type MissionStore = ReturnType<typeof createMissionStateStore>;
type SessionWorkspaceScope = ReturnType<typeof createSessionWorkspaceScope>;

// Default lifecycle: schema -> project-wide idempotent migration/tombstone ->
// stale-effect recovery -> adapter/commands, all before hooks/tools exist.
// An explicit `overrides.runtime.workUnit` (even `undefined`) skips it.
async function setupWorkUnit(
  ctx: Plugin.Context,
  projectID: string,
  store: MissionStore,
  overrides: SwarmxPluginOverrides,
): Promise<WorkUnitRuntime | undefined> {
  if (hasExplicitWorkUnit(overrides.runtime)) return undefined;
  const legacyLifecycle = createLegacyLifecycleStore(store);
  const db = await (overrides.workUnitDatabase ?? (() => getSwarmMailDatabaseAdapter()))();
  const workUnit = await setupWorkUnitRuntime(db, {
    projectID,
    migrate: { project: projectID, legacyStore: legacyLifecycle },
    legacyReader: legacyLifecycle,
    ...(overrides.workUnitTrace === undefined ? {} : { trace: overrides.workUnitTrace }),
    ...(overrides.workUnitEffectPorts === undefined ? {} : { effectPorts: overrides.workUnitEffectPorts }),
  });
  overrides.workUnitTrace?.("runtime");
  // Pending operator downgrade for this project only, before hooks/tools.
  // Raw storage: the tombstone guard would refuse lifecycle removals.
  await consumePendingDowngrade(db, ctx.storage as unknown as MissionStorageLike, projectID);
  return workUnit;
}

async function resolveHostWorkerProtocol(ctx: Plugin.Context): Promise<string> {
  const skills = await ctx.skill.list().catch((error) => {
    logSwallowed("swarmx:setup:skill-list", error);
    return undefined;
  });
  const catalogProtocol = skills?.data.find((skill) => skill.id === "swarm-worker-protocol")?.content;
  // Fall back to the bundled protocol so workers always receive the survival
  // checklist even when the host does not expose the skill via ctx.skill.list().
  return resolveWorkerProtocol(
    typeof catalogProtocol === "string" ? catalogProtocol : DEFAULT_WORKER_PROTOCOL,
  );
}

function createSessionDirectoryResolver(
  ctx: Plugin.Context,
): (sessionID?: string) => Promise<string | undefined> {
  return async (sessionID) => {
    if (typeof sessionID !== "string" || sessionID.length === 0) return undefined;
    try {
      const session = await ctx.session.get({ sessionID });
      const record = session as { location?: { directory?: unknown }; directory?: unknown };
      const directory = record.location?.directory ?? record.directory;
      return typeof directory === "string" && directory.trim().length > 0 ? directory : undefined;
    } catch {
      // swarmx: intentional-swallow a missing session keeps the setup path as fallback
      return undefined;
    }
  };
}

function createWorkspaceSetup(ctx: Plugin.Context, projectID: string) {
  // Per-session runtime state: parallel coordinators and workers must never
  // overwrite each other's active project (plan §1.3/§3.1).
  const workspaceScope = createSessionWorkspaceScope();
  const resolveSessionDirectory = createSessionDirectoryResolver(ctx);
  const workspaceResolver = new WorkspaceResolver({
    resolveDirectory: (sessionID) => resolveSessionDirectory(sessionID),
    hostProjectID: projectID,
    fallbackDirectory: ctx.location.project.canonical,
  });
  return { workspaceScope, resolveSessionDirectory, workspaceResolver };
}

function createSwarmxRuntime(
  ctx: Plugin.Context,
  input: {
    readonly store: MissionStore;
    readonly workUnit: WorkUnitRuntime | undefined;
    readonly projectID: string;
    readonly workerProtocol: string;
    readonly workspaceScope: SessionWorkspaceScope;
    readonly resolveSessionDirectory: (sessionID?: string) => Promise<string | undefined>;
    readonly workspaceResolver: WorkspaceResolver;
  },
  overrides: SwarmxPluginOverrides,
): SwarmxRuntime {
  const { store, workUnit, projectID, workerProtocol, workspaceScope, resolveSessionDirectory, workspaceResolver } = input;
  return {
    ...createSwarmCliRunner(),
    listAgents: () => ctx.agent.list() as unknown as Promise<DispatchAgentList>,
    resolveWorkerCell: async (sessionID) => {
      const messages = await ctx.session.context({ sessionID });
      const firstUser = messages.find((message) => message.type === "user");
      if (firstUser === undefined) return undefined;
      try {
        return extractCellMarker({ prompt: firstUser.text });
      } catch {
        return undefined;
      }
    },
    resolveWorkerParentSession: async (sessionID) => {
      try {
        return (await ctx.session.get({ sessionID })).parentID ?? null;
      } catch {
        return undefined;
      }
    },
    store: workUnit?.store ?? store,
    ...(workUnit === undefined ? {} : { workUnit }),
    projectID,
    get projectPath() {
      return workspaceScope.projectPath() ?? ctx.location.project.canonical;
    },
    resolveProjectPath: resolveSessionDirectory,
    resolveWorkspace: async (sessionID) => await workspaceResolver.resolve(sessionID),
    recordWorkspacePath: async (identity) => {
      const db = workUnit?.db;
      if (db === undefined) return;
      await persistWorkspacePath(db, identity);
    },
    workspaceScope,
    sessionID: () => workspaceScope.sessionID(),
    workerProtocol,
    sessionEvents:
      workUnit === undefined
        ? // Bare runtimes without a database can only keep the file capture.
          createSessionEventWriter()
        : // Ledger-first: swarmx_events is the source, the JSONL line is its projection.
          createLedgerSessionEventSink(createDatabaseSessionEventAppend(workUnit.db)),
    ...overrides.runtime,
  };
}

async function registerToolHooks(
  ctx: Plugin.Context,
  runtime: SwarmxRuntime,
  store: MissionStore,
  projectID: string,
  workspaceScope: SessionWorkspaceScope,
): Promise<void> {
  // Build/test serialisation: SQL fenced WorkUnit lock only. CLI-only runtimes
  // without WorkUnit do not serialise builds and never write KV lock keys.
  const guards = createBuildLockGuards(projectID, () => runtime.workUnit);
  // Session state is carried by the AsyncLocalStorage scope around each hook,
  // so the dispatch hooks need no global "active session" setter.
  const dispatchHooks = createDispatchHooks(store, runtime, guards, () => {});

  await ctx.tool.hook("execute.before", async (event) => {
    await workspaceScope.run(event.sessionID, async () => {
      await syncWorkspace(runtime, event.sessionID);
      await renewWorkerLeaseForSession(runtime, event.sessionID);
      await dispatchHooks.before(event);
    });
  });

  await ctx.tool.hook("execute.after", async (event) => {
    await workspaceScope.run(event.sessionID, async () => {
      await syncWorkspace(runtime, event.sessionID);
      await dispatchHooks.after(event);
    });
  });
}

function isFailedIdleEvent(record: Record<string, unknown>): boolean {
  const idle = record.idle_outcome ?? record.idleOutcome;
  if (idle === "failed") return true;
  return (record.type === "idle_outcome" || record.kind === "idle_outcome") && record.outcome === "failed";
}

async function failBoundUnitOnIdle(
  workUnit: WorkUnitRuntime,
  runtime: SwarmxRuntime,
  sessionID: string,
  record: Record<string, unknown>,
): Promise<void> {
  const unit = await findLiveUnitByWorkerSession(workUnit.db, sessionID);
  if (unit === null || (unit.state !== "BOUND" && unit.state !== "RESERVED")) return;
  const mission = await getMissionByPk(workUnit.db, unit.mission_pk);
  if (mission === null) return;
  const source = record.result ?? record;
  const failureClass = classifyFailure(source);
  const actor = { kind: "coordinator" as const, sessionId: mission.session_id };
  if (failureClass === "environment_blocked") {
    await workUnit.commands.failEnvironmentBlocked(actor, {
      unitId: unit.id,
      fence: unit.fence,
      reason: "idle_outcome=failed",
      environment: environmentName(source),
    });
  } else {
    await workUnit.commands.failTransient(actor, {
      unitId: unit.id,
      fence: unit.fence,
      failureClass,
      reason: "idle_outcome=failed",
    });
  }
  emitDecision(runtime.sessionEvents, {
    sessionID: mission.session_id,
    epicID: unit.cell_id ?? "",
    decisionType: "idle_failed",
    code: "idle_failed",
    correlationId: unit.call_id,
    payload: { unit_id: unit.id, failure_class: failureClass },
  });
}

async function registerIdleHook(
  ctx: Plugin.Context,
  runtime: SwarmxRuntime,
  workUnit: WorkUnitRuntime | undefined,
): Promise<void> {
  // Idle hook: a worker session that goes idle with a failed outcome fails
  // its bound unit immediately instead of waiting for the lease reaper.
  await ctx.session.hook("experimental.idle", async (idleEvent) => {
    if (workUnit === undefined) return;
    const record = idleEvent as unknown as Record<string, unknown>;
    const sessionID = typeof record.sessionID === "string" ? record.sessionID : undefined;
    if (sessionID === undefined || !isFailedIdleEvent(record)) return;
    try {
      await failBoundUnitOnIdle(workUnit, runtime, sessionID, record);
    } catch (error) {
      logSwallowed("swarmx:idle-outcome", error, { session: sessionID });
    }
  });
}

async function registerSessionHooks(
  ctx: Plugin.Context,
  runtime: SwarmxRuntime,
  workUnit: WorkUnitRuntime | undefined,
  projectID: string,
): Promise<void> {
  // Context-pressure watchdog: before every model request, read the
  // coordinator's cumulative input tokens and append at most one advisory
  // system part per threshold.
  const tokenWatchdog = createTokenWatchdog();
  await ctx.session.hook(TOKEN_PRESSURE_HOOK_NAME, async (event) => {
    await pushTokenPressureNotice(event, (args) => ctx.session.get(args), tokenWatchdog);
  });

  // Compaction hook: read-only projection of the mission, pushed as facts.
  await ctx.session.hook(COMPACTION_HOOK_NAME, async (event) => {
    await pushCompactionContribution(event, runtime, projectID);
  });

  await registerIdleHook(ctx, runtime, workUnit);
}

/**
 * Builds the plugin definition.
 *
 * @param overrides - optional runtime overrides (tests); production uses the
 * default export.
 */
export function createSwarmxPlugin(overrides: SwarmxPluginOverrides = {}) {
  return Plugin.define({
    id: "swarmx",

    async setup(ctx: Plugin.Context) {
      const projectID = ctx.location.project.id;
      const store = createMissionStateStore(
        createTombstoneGuardedStorage(ctx.storage as unknown as MissionStorageLike),
        {
          projectID,
          listAgents: () => ctx.agent.list() as unknown as Promise<DispatchAgentList>,
        },
      );
      const workUnit = await setupWorkUnit(ctx, projectID, store, overrides);
      const workerProtocol = await resolveHostWorkerProtocol(ctx);

      const { workspaceScope, resolveSessionDirectory, workspaceResolver } = createWorkspaceSetup(ctx, projectID);
      const runtime = createSwarmxRuntime(
        ctx,
        { store, workUnit, projectID, workerProtocol, workspaceScope, resolveSessionDirectory, workspaceResolver },
        overrides,
      );

      // Pending effects of OPEN missions drain in the background: init must never wait
      // on (or fail from) a backend call.
      void drainOpenMissionEffects(runtime);

      await ctx.permission.hook("evaluate", async (event) => {
        await evaluatePermission(event, runtime);
      });

      // Structural bridge: `Plugin.Context` is nominal (Effect schemas), while
      // the catalogue only needs the synchronous `tool.transform` surface.
      await registerTools(ctx as unknown as ToolContextLike, runtime);

      await registerToolHooks(ctx, runtime, store, projectID, workspaceScope);
      await registerSessionHooks(ctx, runtime, workUnit, projectID);
    },
  });
}

export default createSwarmxPlugin();
