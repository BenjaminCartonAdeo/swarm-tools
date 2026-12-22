/**
 * Tool specs exposed by the plugin: the local spec list and the aggregate
 * lists (`LOCAL_SPECS`, `PROXIED_SPECS`, `ALL_SPECS`) that `catalog.ts`
 * consumes.
 *
 * Split out of `catalog.ts` verbatim (Task 6); declarations unchanged.
 */
import { SWARM_STATUS_SPEC } from "./status";
import { arr, bool, enumOf, local, num, obj, record, str } from "./spec-builder";
import { PROXIED_SPECS } from "./specs-proxied";
import type { ToolSpec } from "../types";

/**
 * Local tools. Handlers run in-process and throw a typed `LocalToolError` when
 * a dependency is missing, so no caller ever sees a silent fake success.
 *
 * `swarm_subtask_prompt` is deliberately served locally even though the CLI
 * 0.63.2 also exposes a backend by that name: the worker marker and protocol
 * deduplication must hold whatever the CLI does, so the plugin owns the
 * rendering.
 */
export const LOCAL_SPECS: readonly ToolSpec[] = [
  SWARM_STATUS_SPEC,
  local(
    "swarm_roster",
    "List dispatchable agents (mode all/subagent) with descriptions. Source of truth for agent selection — replaces the prose roster in swarmx.md.",
  ),
  local(
    "swarm_set_budget",
    "Coordinator-only: fix the spawn and iteration ceilings for the current session. Numbers live in state, not in prose. Call once at Phase 0.",
    {
      mode: enumOf(["audit", "dev"], "Mission mode (default: dev)"),
      max_spawns: num("Spawn ceiling (default: 10 audit / 20 dev)"),
      max_iterations: num("Review iterations per cell (default: 3)"),
    },
  ),
  local(
    "swarm_resolve_agent",
    "Coordinator-only: resolve the best dispatchable agent per cell and, when apply=true, persist its canonical V2 ID in swarmx storage (not Hive). Returns null + needs_arbitration instead of silently defaulting to swarm-worker.",
    {
      cells: arr(
        obj(
          {
            bead_id: str(),
            title: str(),
            files: arr(str()),
            tier: enumOf(["fast", "medium", "heavy"], "Preferred tier when a matching tier agent exists"),
          },
          ["title"],
        ),
        "Cells to place",
      ),
      swarm_worker: str("Name of the mechanical fallback agent (default: swarm-worker)"),
      apply: bool("Persist assignments in swarmx storage; the gate reads this assignment"),
    },
    ["cells"],
  ),
  local(
    "swarm_set_agent",
    "Coordinator-only: persist a cell's canonical V2 agent ID in swarmx storage (not in Hive). Makes the dispatch decision auditable after the fact.",
    {
      bead_id: str("Cell ID"),
      agent: str("Agent ID or roster name; the canonical V2 ID is stored"),
      rationale: str("Why this agent"),
    },
    ["bead_id", "agent"],
  ),
  local(
    "swarm_subtask_prompt",
    "Generate the assigned cell's V2 subagent prompt, or read its frozen rendered prompt when only bead_id and epic_id are given. Embeds the worker protocol exactly once; fails closed with a load-or-stop instruction when the host cannot supply it. Does not dispatch.",
    {
      agent_name: str("Agent name (required when rendering a new prompt)"),
      bead_id: str("Cell ID"),
      epic_id: str("Epic ID"),
      subtask_title: str("Subtask title (required when rendering a new prompt)"),
      subtask_description: str("Description (required when rendering a new prompt)"),
      files: arr(str(), "Files to work on (required when rendering a new prompt)"),
      shared_context: str("Shared context"),
    },
    ["bead_id", "epic_id"],
  ),
  local(
    "swarm_agent_audit",
    "Audit the current mission's agent dispatch: assignments, spawn counts, swarm-worker share, gate status.",
  ),
  local(
    "swarm_finish",
    "Coordinator-only: finish the current swarmx mission, deactivate dispatch gates, and report the closing reason. Set abandon=true to revoke all pending/succeeded attempts and force-close. Use session_id to target another session, or all_sessions=true to abandon every active mission in the project.",
    {
      reason: str("Why the mission ends"),
      abandon: bool("Revoke all pending/succeeded attempts and force-close the mission"),
      reason_code: enumOf(["blocked", "user"], "Why the mission is abandoned: blocked (technical) or user (voluntary)"),
      session_id: str("Target session ID (defaults to current session)"),
      all_sessions: bool("Abandon all active missions in the project"),
    },
  ),
  local(
    "swarm_mission_status",
    "Coordinator-only: read-only status of all missions and attempts in the project, including stale sessions and orphaned attempts.",
  ),
  local(
    "swarm_cancel_completion",
    "Coordinator-only: cancel a pending completion, or reap an attempt whose worker never submitted, without a review receipt. Requires an explicit reason; preserves history and frees the cell for retry.",
    { bead_id: str("Cell ID"), reason: str("Cancellation reason", { minLength: 1 }) },
    ["bead_id", "reason"],
  ),
  local(
    "swarm_reconcile",
    "Coordinator-only, idempotent: expires overdue leases to FAILED(lease_expired), replays a blocked CLOSING mission, settles units stuck in PUBLISHING or RETURNING, and reports projection drift (mode=repair rewrites it). Returns units, leases, mission and projection sections.",
    {
      cell_id: str("Cell ID to reconcile (defaults to every stuck unit of the mission)"),
      mode: enumOf(["report", "repair"], "Projection drift handling: report only, or repair (default: report)"),
    },
  ),
  local(
    "swarm_waive_dependency",
    "Coordinator-only: waive a declared dependency that has no DONE unit so the cell may be dispatched. Requires a non-blank reason; set revoke=true to restore the gate. Idempotent.",
    {
      cell_id: str("Cell whose dependency is waived"),
      dependency_id: str("Declared dependency key to waive"),
      reason: str("Why the dependency is not needed"),
      revoke: bool("Remove an existing waiver"),
    },
    ["cell_id", "dependency_id"],
  ),
  local(
    "swarm_amend_completion",
    "Worker-only: amend files_touched on your own pending completion. Excludes untracked files and files without a diff; returns the effective list.",
    {
      bead_id: str("Cell ID"),
      files_touched: arr(str(), "Requested file paths"),
      reason: str("Amendment reason", { minLength: 1 }),
    },
    ["bead_id", "files_touched", "reason"],
  ),
  local(
    "swarm_probe",
    "Coordinator-only: run a read-only probe (git status, gh pr checks, etc.) without dispatching a worker. Does not consume spawn or iteration budget.",
    { command: str("Read-only command to execute", { minLength: 1 }) },
  ),
  local(
    "swarm_doctor",
    "Read-only doctor: reports the plugin/CLI/installed-assets/swarm-mail version handshake and flags drift with actionable next steps. Performs no write.",
    {
      project_path: str("Project root (defaults to the current project)"),
      target: str("Installed assets directory to inspect (reads <target>/.swarmx/manifest.json)"),
      runtime_versions: record(
        str("Version string"),
        'Version overrides for the running process, keyed by package name (for example "swarm-mail")',
      ),
    },
  ),
  local(
    "swarm_worker_result",
    "Coordinator-only: record a broker worker's returned result as completion evidence (summary, files, tests) without requiring swarm tools on the worker; then use swarm_review to review the scoped diff.",
    {
      bead_id: str("Cell ID"),
      summary: str("Concise final summary returned by the broker worker"),
      files_touched: arr(str(), "Files modified by the worker (defaults to the cell spec files)"),
      result: str("Raw final response from the broker worker (optional)"),
      verification: arr(
        obj(
          {
            name: str("Verification step name"),
            command: str("Command run"),
            exit_code: num("Process exit code"),
            output: str("Command output"),
          },
          ["name", "command", "exit_code", "output"],
        ),
        "Verification steps reported by the broker worker",
      ),
      start_time: num("Start timestamp in Unix milliseconds (defaults to the unit assignment time)"),
    },
    ["bead_id", "summary"],
  ),
  local(
    "swarm_reset",
    "Reset the current swarm mission: clear attempts, assignments, and budget. Use to recover from a blocked mission.",
  ),
  local(
    "swarm_repo_inventory",
    "Generate a read-only repo inventory: file count by top-level directory and extension, plus a bounded file list. Useful for audit and decomposition.",
  ),
  local(
    "swarm_preflight",
    "Check repository prerequisites before running swarm work: dependencies, test runner, Git remote, GitHub CLI, and working-tree cleanliness. Dirty trees require an explicit audited override.",
    {
      allow_dirty: bool("Accept a dirty working tree after an explicit audit"),
      dirty_reason: str("Why existing changes were audited and accepted", { minLength: 1 }),
    },
  ),
  local(
    "swarm_start_mission",
    "Coordinator-only: validate, draft, confirm and create a whole mission in one call. Validates cells/budget/preflight, resolves agents, freezes worker prompts and returns one subagent action per ready cell. Confirm with the returned hash; --auto creates at the first call only when the draft is valid, decision-free and risk-free.",
    {
      raw_args: str(
        "The /swarmx argument string (--fast, --auto, --confirm-only, --grill, --jira KEY, --max-spawns N, --max-iterations N, --accept-risk)",
      ),
      task: str("Mission task; falls back to raw_args free text or the plan's task"),
      cells: arr(
        obj(
          {
            key: str("Stable cell key, lowercase kebab-case"),
            title: str(),
            description: str(),
            files: arr(str(), "Files the cell owns (exclusive locks); empty only for research, audit, publish"),
            depends_on: arr(str(), "Earlier cell keys this cell waits for"),
            agent: str("Canonical agent id; resolved from the roster when omitted"),
            tier: enumOf(["fast", "medium", "heavy"]),
            kind: enumOf(["work", "research", "audit", "publish"]),
            verification: enumOf(["trust-receipt", "rerun"]),
          },
          ["key", "title", "description", "kind"],
        ),
        "Cells; omit when plan_path imports them",
      ),
      plan_path: str("Markdown plan containing one fenced swarmx-mission JSON block"),
      jira_key: str("Jira key the coordinator already enriched (for example SPOM-5988)"),
      allow_dirty: bool("Accept a dirty working tree after an explicit audit"),
      dirty_reason: str("Why existing changes were audited and accepted"),
      mode: enumOf(["audit", "dev"], "Mission mode (default: audit when no cell is work)"),
      confirm: str("Draft hash returned by the previous call; creates the mission"),
      accept_risk: bool("Consent to cells × per-cell iterations > max_spawns (only when given)"),
      decisions: record(
        obj(
          {
            agent: str("Chosen agent id"),
            reason: str("Why this agent (non-blank)"),
          },
          ["agent", "reason"],
        ),
        "Per-cell decisions keyed by cell key; required only for cells the resolver cannot place",
      ),
    },
    [],
  ),
];
/**
 * All exposed tool specs: proxied first, then local, in registration order.
 * Length is derived, never advertised as a literal.
 */
export const ALL_SPECS: readonly ToolSpec[] = Object.freeze([
  ...PROXIED_SPECS,
  ...LOCAL_SPECS,
]);

/** Backwards-compatible alias of {@link ALL_SPECS}. */
export const SWARMX_TOOL_SPECS: readonly ToolSpec[] = ALL_SPECS;

export { PROXIED_SPECS };
