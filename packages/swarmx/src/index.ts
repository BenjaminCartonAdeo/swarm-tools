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
import { COMPACTION_HOOK_NAME, buildCompactionContribution } from "./compaction";
import { resolveWorkerProtocol } from "./roster";
import { DEFAULT_WORKER_PROTOCOL } from "./worker-protocol-default";
import { createSessionEventWriter } from "./session-events";
import { TOKEN_PRESSURE_HOOK_NAME, createTokenWatchdog } from "./token-watchdog";
import {
  extractCellMarker,
  gateBefore,
  settleAfter,
  type DispatchAfterEvent,
  type DispatchBeforeEvent,
} from "./dispatch";
import {
  createMissionStateStore,
  createTombstoneGuardedStorage,
  listAssignments,
  listAttempts,
  readMission,
  selectPendingOrphans,
  type MissionStorageLike,
  createLegacyLifecycleStore,
} from "./state";
import type { DispatchAgentInfo, DispatchAgentList, SwarmxRuntime, ToolContextLike } from "./types";
import { getSwarmMailDatabaseAdapter, type DatabaseAdapter } from "swarm-mail";
import { consumePendingDowngrade, setupWorkUnitRuntime, type WorkUnitRuntime } from "./workunit/ports";
import { getMission } from "./workunit/mission";
import { logSwallowed } from "./log";
import { acquireWorkUnitLock, BUILD_LOCK_STALE_MS, buildLockName, releaseWorkUnitLock } from "./workunit/locks";
import { listUnits } from "./workunit/mission";
import { projectMission, selectMissionOrphanCandidates } from "./workunit/projection";

/**
 * True only when `swarm` is invoked as a command word (bare or as a path)
 * followed by `tool`, or inside the payload of `sh|bash|zsh -c`.
 *
 * A mention inside the quoted argument of another command — `grep "swarm tool"`,
 * `git commit -m "fix swarm tool"` — is prose, not an invocation, and is allowed.
 */
export function isSwarmCliToolCommand(command: string): boolean {
  const { commands, nested } = tokenizeShellCommands(command);
  if (commands.some(isSwarmToolCommandWords)) return true;
  return nested.some(isSwarmCliToolCommand);
}

const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

function isSwarmToolCommandWords(words: readonly string[]): boolean {
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] ?? "")) index += 1;
  const executable = words[index];
  if (executable === undefined) return false;
  const name = executable.split("/").at(-1) ?? "";
  if (SHELL_NAMES.has(name)) {
    const payload = shellPayload(words, index);
    if (payload !== undefined && isSwarmCliToolCommand(payload)) return true;
  }
  return name === "swarm" && words[index + 1] === "tool";
}

/** `sh -c <payload>` (also `-lc`, `-ec`): the next word is a shell script. */
function shellPayload(words: readonly string[], index: number): string | undefined {
  for (let cursor = index + 1; cursor < words.length; cursor += 1) {
    const word = words[cursor] ?? "";
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(word)) return words[cursor + 1];
    if (!word.startsWith("-")) return undefined;
  }
  return undefined;
}

interface ShellScan {
  readonly commands: readonly (readonly string[])[];
  readonly nested: readonly string[];
}

/**
 * Small quote-aware tokenizer.
 *
 * Splits the source into simple commands on `;`, `&&`, `||`, `|`, newlines and
 * grouping parentheses, strips quoting, and keeps `$(…)` / backtick payloads in
 * `nested` so they can be scanned recursively. Quoted text stays one word, which
 * is what distinguishes `echo "swarm tool"` from an actual invocation.
 */
function tokenizeShellCommands(source: string): ShellScan {
  const commands: string[][] = [];
  const nested: string[] = [];
  let words: string[] = [];
  let current = "";
  let hasCurrent = false;
  let quote: "'" | '"' | null = null;
  let index = 0;

  const flushWord = (): void => {
    if (!hasCurrent) return;
    words.push(current);
    current = "";
    hasCurrent = false;
  };
  const flushCommand = (): void => {
    flushWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };

  while (index < source.length) {
    const character = source[index] ?? "";
    if (quote === "'") {
      if (character === "'") quote = null;
      else {
        current += character;
        hasCurrent = true;
      }
      index += 1;
      continue;
    }
    if (quote === '"') {
      if (character === '"') {
        quote = null;
        index += 1;
        continue;
      }
      if (character === "\\" && index + 1 < source.length) {
        current += source[index + 1] ?? "";
        hasCurrent = true;
        index += 2;
        continue;
      }
      if (character === "$" && source[index + 1] === "(") {
        const end = closingParen(source, index + 1);
        nested.push(source.slice(index + 2, end));
        index = end + 1;
        continue;
      }
      if (character === "`") {
        const end = closingBacktick(source, index + 1);
        nested.push(source.slice(index + 1, end));
        index = end + 1;
        continue;
      }
      current += character;
      hasCurrent = true;
      index += 1;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      hasCurrent = true;
      index += 1;
      continue;
    }
    if (character === "\\") {
      if (index + 1 < source.length) {
        current += source[index + 1] ?? "";
        hasCurrent = true;
        index += 2;
      } else {
        index += 1;
      }
      continue;
    }
    if (character === "$" && source[index + 1] === "(") {
      const end = closingParen(source, index + 1);
      nested.push(source.slice(index + 2, end));
      index = end + 1;
      continue;
    }
    if (character === "`") {
      const end = closingBacktick(source, index + 1);
      nested.push(source.slice(index + 1, end));
      index = end + 1;
      continue;
    }
    if (character === ";" || character === "\n" || character === "\r") {
      flushCommand();
      index += 1;
      continue;
    }
    if (character === "|") {
      flushCommand();
      index += source[index + 1] === "|" ? 2 : 1;
      continue;
    }
    if (character === "&") {
      flushCommand();
      index += source[index + 1] === "&" ? 2 : 1;
      continue;
    }
    if (character === "(" || character === ")") {
      flushCommand();
      index += 1;
      continue;
    }
    if (character === " " || character === "\t") {
      flushWord();
      index += 1;
      continue;
    }
    current += character;
    hasCurrent = true;
    index += 1;
  }
  flushCommand();
  return { commands, nested };
}

function closingParen(source: string, openIndex: number): number {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let index = openIndex; index < source.length; index += 1) {
    const character = source[index] ?? "";
    if (quote !== null) {
      if (character === "\\" && quote === '"') index += 1;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (character === "\\") index += 1;
    else if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return source.length - 1;
}

function closingBacktick(source: string, startIndex: number): number {
  for (let index = startIndex; index < source.length; index += 1) {
    if (source[index] === "\\") index += 1;
    else if (source[index] === "`") return index;
  }
  return source.length - 1;
}

function isBuildOrTestCommand(command: string): boolean {
  const normalized = command.toLowerCase();
  return [
    /\b(?:\.\/)?mvnw?\b.*\b(?:test|compile|package|verify|install)\b/,
    /\b(?:\.\/)?gradlew?\b.*\b(?:test|build|check)\b/,
    /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|typecheck|check)\b/,
    /\b(?:go|cargo)\s+(?:test|build|check)\b/,
  ].some((pattern) => pattern.test(normalized));
}

type WorkerMutationDenial = "mission_inactive" | "pending_completion" | "token_missing" | "revoked" | "not_owner" | "read_only_followup";

async function workerMutationDenial(
  runtime: SwarmxRuntime,
  sessionID: string,
  agentID: string | undefined,
): Promise<WorkerMutationDenial | undefined> {
  if (runtime.listAgents === undefined) return "token_missing";
  let caller: { readonly mode: string } | undefined;
  try {
    const listed = await runtime.listAgents();
    const agents: readonly DispatchAgentInfo[] = Array.isArray(listed)
      ? (listed as readonly DispatchAgentInfo[])
      : (listed as { readonly data: readonly DispatchAgentInfo[] }).data;
    caller = agents.find((agent: DispatchAgentInfo) => agent.id === agentID);
  } catch {
    return "token_missing";
  }
  if (caller === undefined) return "token_missing";
  if (caller.mode === "primary") return undefined;
  // Worker capabilities are WorkUnit-only: a CLI-only runtime never binds legacy KV attempts.
  const native = runtime.workUnit;
  if (
    native === undefined ||
    runtime.projectID === undefined ||
    runtime.resolveWorkerParentSession === undefined ||
    runtime.resolveWorkerCell === undefined
  ) {
    return "token_missing";
  }
  let parentSessionID: string | null | undefined;
  let marker;
  try {
    [parentSessionID, marker] = await Promise.all([
      runtime.resolveWorkerParentSession(sessionID),
      runtime.resolveWorkerCell(sessionID),
    ]);
  } catch {
    return "token_missing";
  }
  if (parentSessionID === null) return caller.mode !== "all" ? "token_missing" : undefined;
  if (parentSessionID === undefined) return "token_missing";
  let mission;
  try {
    mission = await native.store.load(runtime.projectID, parentSessionID);
  } catch {
    return "token_missing";
  }
  if (mission === undefined) return undefined;
  if (!mission.active) return marker !== undefined ? "mission_inactive" : undefined;
  if (marker?.dispatchToken === undefined || agentID === undefined) return "token_missing";
  let bindingStatus: "bound" | "already_bound" | "not_owner" | "revoked" | "inactive" | "token_missing";
  let followup: boolean;
  try {
    {
      const missionRow = await getMission(native.db, runtime.projectID, parentSessionID);
      if (missionRow === null || missionRow.mission_id !== mission.missionID) {
        bindingStatus = "inactive";
        followup = false;
      } else {
        const unit = (await listUnits(native.db, missionRow.id)).find((candidate) =>
          candidate.dispatch_token === marker?.dispatchToken &&
          candidate.cell_id === marker.cellID &&
          candidate.worker_agent === agentID,
        );
        if (unit === undefined) {
          bindingStatus = "token_missing";
          followup = false;
        } else if (unit.state === "BOUND") {
          bindingStatus = unit.worker_session === sessionID ? "already_bound" : "not_owner";
          followup = unit.budget_charge === 0;
        } else if (unit.state === "RESERVED") {
          const bound = await native.commands.bindWorker(
            { kind: "coordinator", sessionId: parentSessionID },
            { unitId: unit.id, unitFence: unit.fence, workerSessionId: sessionID, workerAgent: agentID },
          );
          bindingStatus = "bound";
          followup = bound.budget_charge === 0;
        } else if (
          (unit.state === "SUBMITTED" || unit.state === "IN_REVIEW") &&
          unit.worker_session === sessionID
        ) {
          // Native pending completion: authoritative without any legacy store.
          return "pending_completion";
        } else {
          bindingStatus = unit.state === "REVOKED" ? "revoked" : "token_missing";
          followup = false;
        }
      }
    }
  } catch {
    return "token_missing";
  }
  if (bindingStatus === "not_owner") return "not_owner";
  if (bindingStatus === "revoked") return "revoked";
  if (bindingStatus === "inactive") return "mission_inactive";
  if (bindingStatus !== "bound" && bindingStatus !== "already_bound") return "token_missing";
  if (followup) return "read_only_followup";
  // Native SUBMITTED/IN_REVIEW denial above is authoritative; there is no
  // raw-KV pending-completion overlay.
  return undefined;
}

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
      // Default lifecycle: schema -> project-wide idempotent migration/tombstone ->
      // stale-effect recovery -> adapter/commands, all before hooks/tools exist.
      // An explicit `overrides.runtime.workUnit` (even `undefined`) skips it.
      let workUnit: WorkUnitRuntime | undefined;
      if (!hasExplicitWorkUnit(overrides.runtime)) {
        const legacyLifecycle = createLegacyLifecycleStore(store);
        const db = await (overrides.workUnitDatabase ?? (() => getSwarmMailDatabaseAdapter()))();
        workUnit = await setupWorkUnitRuntime(db, {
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
      }
      const skills = await ctx.skill.list().catch((error) => {
        logSwallowed("swarmx:setup:skill-list", error);
        return undefined;
      });
      const catalogProtocol = skills?.data.find((skill) => skill.id === "swarm-worker-protocol")?.content;
      // Fall back to the bundled protocol so workers always receive the survival
      // checklist even when the host does not expose the skill via ctx.skill.list().
      const workerProtocol = resolveWorkerProtocol(
        typeof catalogProtocol === "string" ? catalogProtocol : DEFAULT_WORKER_PROTOCOL,
      );

      // Session id fallback: local tool handlers prefer their per-call context,
      // but the `execute.before` hook already carries the session for hosts that
      // only expose it there.
      let activeSessionID: string | undefined;
      const runtime: SwarmxRuntime = {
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
        projectPath: ctx.location.project.canonical,
        sessionID: () => activeSessionID,
        workerProtocol,
        sessionEvents: createSessionEventWriter(),
        ...overrides.runtime,
      };

      // Pending effects of OPEN missions drain in the background: init must never wait
      // on (or fail from) a backend call.
      void drainOpenMissionEffects(runtime);

      await ctx.permission.hook("evaluate", async (event) => {
        if (
          event.action === "shell" &&
          event.resources.some(isSwarmCliToolCommand)
        ) {
          event.effect = "deny";
          event.message = "Use the swarmx plugin tools; direct swarm CLI calls bypass mission gates.";
          return;
        }
        if (["edit", "write", "patch", "shell"].includes(event.action)) {
          const reason = await workerMutationDenial(runtime, event.sessionID, event.agent);
          if (reason !== undefined) {
            event.effect = "deny";
            event.message = `worker dispatch capability is revoked, unbound, or not owned by this session (${reason}).`;
            return;
          }
        }
      });

      // Structural bridge: `Plugin.Context` is nominal (Effect schemas), while
      // the catalogue only needs the synchronous `tool.transform` surface.
      await registerTools(ctx as unknown as ToolContextLike, runtime);

      // Build/test serialisation: SQL fenced WorkUnit lock only. CLI-only runtimes
      // without WorkUnit do not serialise builds and never write KV lock keys.
      const buildLockFences = new Map<string, number>();
      const acquireShellBuildLock = async (sessionID: string, callID: string, command: string): Promise<boolean> => {
        const native = runtime.workUnit;
        if (native === undefined) return true;
        const result = await acquireWorkUnitLock(native.db, {
          name: buildLockName(projectID),
          token: callID,
          ownerSession: sessionID,
          now: Date.now(),
          staleAfterMs: BUILD_LOCK_STALE_MS,
        });
        if (result.acquired) buildLockFences.set(callID, result.fence);
        return result.acquired;
      };
      const releaseShellBuildLock = async (callID: string): Promise<boolean> => {
        const native = runtime.workUnit;
        if (native === undefined) return false;
        const fence = buildLockFences.get(callID);
        if (fence === undefined) return false;
        buildLockFences.delete(callID);
        return releaseWorkUnitLock(native.db, { name: buildLockName(projectID), token: callID, fence });
      };

      const before = (event: {
        tool: string;
        sessionID: string;
        agent: string;
        messageID: string;
        id: string;
        input: unknown;
      }): DispatchBeforeEvent => ({
        tool: event.tool,
        sessionID: event.sessionID,
        agent: event.agent,
        messageID: event.messageID,
        id: event.id,
        input: event.input,
      });

      await ctx.tool.hook("execute.before", async (event) => {
        activeSessionID = event.sessionID;
        if (event.tool === "shell") {
          const input = event.input;
          if (typeof input === "object" && input !== null && "command" in input) {
            const command = input.command;
            if (typeof command === "string" && isBuildOrTestCommand(command)) {
              const acquired = await acquireShellBuildLock(event.sessionID, event.id, command).catch(() => false);
              if (!acquired) {
                throw new Error(
                  "another build/test is already running in this project; wait for it to finish before compiling again.",
                );
              }
            }
          }
        }
        await gateBefore(store, before(event), runtime.workUnit);
      });

      await ctx.tool.hook("execute.after", async (event) => {
        if (event.tool === "shell") {
          await releaseShellBuildLock(event.id).catch((error) =>
            logSwallowed("swarmx:permission:release-build-lock", error, { call: event.id }),
          );
        }
        const base = before(event);
        const settled: DispatchAfterEvent =
          event.status === "completed"
            ? { ...base, status: "completed", result: event.result }
            : { ...base, status: "error", error: event.error };
        await settleAfter(store, settled, runtime.workUnit);
      });

      // Context-pressure watchdog: before every model request, read the
      // coordinator's cumulative input tokens and append at most one advisory
      // system part per threshold. Non-fatal by construction: any failure
      // (session lookup, unexpected payload) is swallowed and never blocks or
      // alters the request beyond the advisory text.
      const tokenWatchdog = createTokenWatchdog();
      await ctx.session.hook(TOKEN_PRESSURE_HOOK_NAME, async (event) => {
        try {
          const session = await ctx.session.get({ sessionID: event.sessionID });
          // Worker (child) sessions have a parent; only the root coordinator is
          // monitored. `null` is treated as a verified root.
          if (session.parentID !== undefined && session.parentID !== null) return;
          const inputTokens = session.tokens?.input;
          if (typeof inputTokens !== "number") return;
          const notice = tokenWatchdog.evaluate(event.sessionID, inputTokens);
          if (notice === undefined) return;
          event.system.push({ type: "text", text: notice.text });
        } catch (error) {
          // A watchdog must never fail the host request.
          logSwallowed("swarmx:token-watchdog", error);
        }
      });

      // Compaction hook: read-only projection of the mission, pushed as facts.
      // `event.result` is deliberately never assigned — doing so would skip the
      // host model compaction. Any failure is a silent no-op (never a throw,
      // never a log: the state may contain user data).
      await ctx.session.hook(COMPACTION_HOOK_NAME, async (event) => {
        try {
          const native = runtime.workUnit;
          if (native !== undefined) {
            // Projected MissionState + loadCells; the orphan count is display-only.
            const row = await getMission(native.db, projectID, event.sessionID);
            if (row === null) return;
            const units = await listUnits(native.db, row.id);
            const state = projectMission({ mission: row, units, assignments: [] });
            const cells = state.active ? await native.store.loadCells(projectID, event.sessionID) : [];
            const contribution = buildCompactionContribution(state, {
              cells,
              pendingOrphans: selectMissionOrphanCandidates({
                units,
                now: runtime.now?.() ?? Date.now(),
                orphanGraceMs: runtime.orphanGraceMs ?? 0,
              }).length,
            });
            if (contribution !== undefined) event.system.push({ type: "text", text: contribution.text });
            return;
          }
          const mission = await readMission(store, projectID, event.sessionID);
          const [attempts, assignments] = await Promise.all([
            listAttempts(store, projectID, event.sessionID, mission),
            listAssignments(store, projectID),
          ]);
          const contribution = buildCompactionContribution(mission, {
            attempts,
            assignments,
            pendingOrphans: selectPendingOrphans(attempts).length,
          });
          if (contribution === undefined) return;
          event.system.push({ type: "text", text: contribution.text });
        } catch {
          // swarmx: intentional-swallow a compaction hook must never fail the host request, and the projection may contain user data.
        }
      });
    },
  });
}

export default createSwarmxPlugin();
