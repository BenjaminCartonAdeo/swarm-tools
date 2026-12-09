/**
 * Tool specs exposed by the swarmx plugin: schema builders and the data lists
 * (`LOCAL_SPECS`, `PROXIED_SPECS`, `ALL_SPECS`) that `catalog.ts` consumes.
 *
 * Split out of `catalog.ts` verbatim; declarations and behaviour unchanged.
 */
import { SWARM_STATUS_SPEC } from "./status";
import type { ToolSpec } from "../types";

type JsonSchema = Record<string, unknown>;
type Properties = Record<string, JsonSchema>;

function withDescription(schema: JsonSchema, description?: string): JsonSchema {
  return description === undefined ? schema : { ...schema, description };
}

/** `string` property with optional JSON Schema constraints (`minLength`, …). */
function str(description?: string, constraints: JsonSchema = {}): JsonSchema {
  return withDescription({ type: "string", ...constraints }, description);
}

/**
 * `number` property with optional JSON Schema constraints (`minimum`, …).
 * `{ integer: true }` maps to the JSON Schema `integer` type.
 */
function num(description?: string, constraints: JsonSchema = {}): JsonSchema {
  const { integer, ...rest } = constraints;
  return withDescription({ type: integer === true ? "integer" : "number", ...rest }, description);
}

/** `boolean` property. */
function bool(description?: string): JsonSchema {
  return withDescription({ type: "boolean" }, description);
}

/** `string` property restricted to a closed enum. */
function enumOf(values: readonly string[], description?: string): JsonSchema {
  return withDescription({ type: "string", enum: [...values] }, description);
}

/** `array` property. */
function arr(items: JsonSchema, description?: string): JsonSchema {
  return withDescription({ type: "array", items }, description);
}

/** Closed nested object (mirrors Zod's default unknown-key stripping). */
function obj(properties: Properties = {}, required: readonly string[] = []): JsonSchema {
  return { type: "object", properties, required: [...required], additionalProperties: false };
}

/** Closed tool input schema. */
function inputSchema(properties: Properties = {}, required: readonly string[] = []): JsonSchema {
  return { type: "object", properties, required: [...required], additionalProperties: false };
}

function backend(
  name: string,
  description: string,
  properties: Properties = {},
  required: readonly string[] = [],
): ToolSpec {
  return {
    name,
    description,
    inputSchema: inputSchema(properties, required),
    kind: "backend",
    status: "active",
    backendName: name,
  };
}

function alias(
  name: string,
  description: string,
  backendName: string,
  properties: Properties = {},
  required: readonly string[] = [],
): ToolSpec {
  return {
    name,
    description,
    inputSchema: inputSchema(properties, required),
    kind: "backend",
    status: "alias",
    backendName,
  };
}

function local(
  name: string,
  description: string,
  properties: Properties = {},
  required: readonly string[] = [],
): ToolSpec {
  return { name, description, inputSchema: inputSchema(properties, required), kind: "local", status: "active" };
}

function deprecated(
  name: string,
  description: string,
  deprecatedReason: string,
  properties: Properties = {},
  required: readonly string[] = [],
): ToolSpec {
  return {
    name,
    description,
    inputSchema: inputSchema(properties, required),
    kind: "backend",
    status: "deprecated",
    deprecatedReason,
  };
}

const PRIORITY: JsonSchema = { minimum: 0, maximum: 3 };
const CELL_STATUS = ["open", "in_progress", "blocked", "closed"] as const;
const WORK_ITEM_TYPE = ["bug", "feature", "task", "epic", "chore"] as const;

const HIVE_SPECS: readonly ToolSpec[] = [
  backend(
    "hive_create",
    "Create a new bead with type-safe validation",
    {
      title: str("Bead title"),
      type: enumOf(WORK_ITEM_TYPE, "Issue type (default: task)"),
      priority: num("Priority 0-3 (default: 2)", PRIORITY),
      description: str("Bead description"),
      parent_id: str("Parent bead ID for epic children"),
    },
    ["title"],
  ),
  backend(
    "hive_create_epic",
    "Create epic with subtasks in one atomic operation",
    {
      epic_title: str("Epic title"),
      epic_description: str("Epic description"),
      subtasks: arr(
        obj(
          {
            title: str(),
            priority: num(undefined, PRIORITY),
            files: arr(str()),
          },
          ["title"],
        ),
        "Subtasks to create under the epic",
      ),
    },
    ["epic_title", "subtasks"],
  ),
  backend(
    "hive_query",
    "Query beads with filters (replaces bd list, bd ready, bd wip)",
    {
      status: enumOf(CELL_STATUS, "Filter by status"),
      type: enumOf(WORK_ITEM_TYPE, "Filter by type"),
      ready: bool("Only show unblocked beads"),
      limit: num("Max results (default: 20)"),
    },
  ),
  backend(
    "hive_update",
    "Update a cell. Subagents may only set status to in_progress or blocked; coordinators own description, priority, and closure changes.",
    {
      id: str("Cell ID"),
      status: enumOf(CELL_STATUS, "New status"),
      description: str("New description"),
      priority: num("New priority", PRIORITY),
    },
    ["id"],
  ),
  backend(
    "hive_close",
    "Coordinator-only outside active swarmx missions. During a mission, workers close through approved swarm_complete; direct hive_close is refused.",
    { id: str("Cell ID"), reason: str("Completion reason") },
    ["id", "reason"],
  ),
  backend("hive_start", "Mark a bead as in-progress", { id: str("Cell ID") }, ["id"]),
  backend("hive_ready", "Get the next ready bead (unblocked, highest priority)"),
  backend(
    "hive_sync",
    "Coordinator-only: sync beads to git at mission end",
    {
      auto_pull: bool("Pull before sync"),
      push: bool("Push after sync (default: true; forced off during an OPEN mission)"),
    },
  ),
  backend(
    "hive_cells",
    `Query cells from the hive database with flexible filtering.

USE THIS TOOL TO:
- List all open cells: hive_cells()
- Find cells by status: hive_cells({ status: "in_progress" })
- Find cells by type: hive_cells({ type: "bug" })
- Get a specific cell by partial ID: hive_cells({ id: "mjkmd" })
- Get the next ready (unblocked) cell: hive_cells({ ready: true })
- Get children of an epic: hive_cells({ parent_id: "epic-id" })
- Combine filters: hive_cells({ status: "open", type: "task" })
- Query another project: hive_cells({ project_key: "/home/joel/clawd" })

RETURNS: Array of cells with id, title, status, priority, type, parent_id, created_at, updated_at

PREFER THIS OVER hive_query when you need to:
- See what work is available
- Check status of multiple cells
- Find cells matching criteria
- Look up a cell by partial ID`,
    {
      id: str("Partial or full cell ID to look up"),
      status: enumOf(CELL_STATUS, "Filter by status"),
      type: enumOf(["task", "bug", "feature", "epic", "chore"], "Filter by type"),
      parent_id: str("Filter by parent epic ID (returns children of an epic)"),
      ready: bool("If true, return only the next unblocked cell"),
      limit: num("Max cells to return (default 20)"),
      project_key: str("Override project scope (use hive_projects to list available)"),
    },
  ),
  // Proven alias: the CLI package itself declares `beads_link_thread` as
  // `{ ...hive_link_thread }` with the exact same `bead_id`/`thread_id` args.
  alias(
    "beads_link_thread",
    "Add metadata linking bead to Agent Mail thread",
    "hive_link_thread",
    { bead_id: str("Cell ID"), thread_id: str("Agent Mail thread ID") },
    ["bead_id", "thread_id"],
  ),
  backend(
    "hive_session_start",
    `Start a new work session with optional handoff notes from previous session.

Chainlink-inspired session management for context preservation across sessions.
Returns previous session's handoff notes if available.

Credit: Chainlink session handoff pattern from https://github.com/dollspace-gay/chainlink`,
    { active_cell_id: str("ID of cell being worked on") },
  ),
  backend(
    "hive_session_end",
    `End current session with handoff notes for next session.

Save context for the next agent/session to pick up where you left off.
Include: what was done, what's next, any blockers or gotchas.

Credit: Chainlink session handoff pattern from https://github.com/dollspace-gay/chainlink`,
    { handoff_notes: str("Notes for next session (e.g., 'Completed X. Next: do Y. Watch out for Z.')") },
  ),
];

const SWARM_MAIL_SPECS: readonly ToolSpec[] = [
  backend(
    "swarmmail_init",
    "Initialize Swarm Mail session (REQUIRED FIRST)",
    {
      project_path: str("Absolute path to the project"),
      agent_name: str("Custom agent name"),
      task_description: str("Task description"),
    },
    ["project_path"],
  ),
  backend(
    "swarmmail_send",
    "Send message to other agents via Swarm Mail",
    {
      to: arr(str(), "Recipient agent names"),
      subject: str("Message subject"),
      body: str("Message body"),
      thread_id: str("Thread ID for grouping"),
      importance: enumOf(["low", "normal", "high", "urgent"], "Message importance"),
      ack_required: bool("Require acknowledgment"),
    },
    ["to", "subject", "body"],
  ),
  backend(
    "swarmmail_inbox",
    "Fetch inbox (CONTEXT-SAFE: bodies excluded, max 5 messages)",
    {
      limit: num("Max messages (max 5)", { maximum: 5 }),
      urgent_only: bool("Only urgent messages"),
    },
  ),
  backend(
    "swarmmail_read_message",
    "Fetch ONE message body by ID",
    { message_id: num("Message ID") },
    ["message_id"],
  ),
  backend(
    "swarmmail_reserve",
    "Reserve file paths for exclusive editing",
    {
      paths: arr(str(), "File paths/patterns"),
      ttl_seconds: num("Reservation TTL"),
      exclusive: bool("Exclusive lock"),
      reason: str("Reservation reason"),
    },
    ["paths"],
  ),
  backend(
    "swarmmail_release",
    "Release file reservations",
    {
      paths: arr(str(), "Paths to release"),
      reservation_ids: arr(num(), "Reservation IDs"),
    },
  ),
  backend("swarmmail_release_all", "Coordinator-only: release all file reservations in the project (override)"),
  backend(
    "swarmmail_release_agent",
    "Coordinator-only: release all file reservations for a specific agent (override)",
    { agent_name: str("Target agent name") },
    ["agent_name"],
  ),
  backend("swarmmail_ack", "Acknowledge a message", { message_id: num("Message ID") }, ["message_id"]),
  backend("swarmmail_health", "Check Swarm Mail database health"),
];

const STRUCTURED_SPECS: readonly ToolSpec[] = [
  backend("structured_extract_json", "Extract JSON from markdown/text response", { text: str("Text containing JSON") }, [
    "text",
  ]),
  backend(
    "structured_validate",
    "Validate agent response against a schema",
    {
      response: str("Agent response to validate"),
      schema_name: enumOf(["evaluation", "task_decomposition", "cell_tree"], "Schema to validate against"),
      max_retries: num("Max retries", { minimum: 1, maximum: 5 }),
    },
    ["response", "schema_name"],
  ),
  backend("structured_parse_evaluation", "Parse and validate evaluation response", { response: str("Agent response") }, [
    "response",
  ]),
  backend(
    "structured_parse_decomposition",
    "Parse and validate task decomposition response",
    { response: str("Agent response") },
    ["response"],
  ),
  backend("structured_parse_cell_tree", "Parse and validate bead tree response", { response: str("Agent response") }, [
    "response",
  ]),
];

const SWARM_SPECS: readonly ToolSpec[] = [
  backend(
    "swarm_init",
    "Initialize swarm session and check tool availability",
    {
      project_path: str("Project path"),
      isolation: enumOf(
        ["worktree", "reservation"],
        "Isolation mode: 'worktree' for git worktree isolation, 'reservation' for file reservations (default)",
      ),
    },
  ),
  backend(
    "swarm_select_strategy",
    "Analyze task and recommend decomposition strategy",
    {
      task: str("Task to analyze", { minLength: 1 }),
      codebase_context: str("Codebase context"),
    },
    ["task"],
  ),
  backend(
    "swarm_plan_prompt",
    "Generate strategy-specific decomposition prompt",
    {
      task: str("Task to decompose", { minLength: 1 }),
      strategy: enumOf(["file-based", "feature-based", "risk-based", "auto"], "Decomposition strategy"),
      max_subtasks: num("Max subtasks", { integer: true, minimum: 2, maximum: 10 }),
      context: str("Additional context"),
      query_cass: bool("Query CASS for similar tasks"),
      cass_limit: num("CASS limit", { integer: true, minimum: 1, maximum: 10 }),
    },
    ["task"],
  ),
  backend(
    "swarm_decompose",
    "Generate decomposition prompt for breaking task into subtasks",
    {
      task: str("Task to decompose", { minLength: 1 }),
      max_subtasks: num("Max subtasks", { integer: true, minimum: 2, maximum: 10 }),
      context: str("Additional context"),
      query_cass: bool("Query CASS"),
      cass_limit: num("CASS limit", { integer: true, minimum: 1, maximum: 10 }),
    },
    ["task"],
  ),
  backend(
    "swarm_validate_decomposition",
    "Validate a decomposition response against CellTreeSchema",
    { response: str("Decomposition response") },
    ["response"],
  ),
  backend(
    "swarm_progress",
    "Report progress on a subtask to coordinator. Terminal statuses (completed/failed) are refused: use swarm_complete to submit a completion for review.",
    {
      project_key: str("Project key"),
      agent_name: str("Agent name"),
      bead_id: str("Cell ID"),
      status: enumOf(["in_progress", "blocked", "completed", "failed"], "Status"),
      message: str("Progress message"),
      progress_percent: num("Progress %", { minimum: 0, maximum: 100 }),
      files_touched: arr(str(), "Files modified"),
    },
    ["project_key", "agent_name", "bead_id", "status"],
  ),
  backend(
    "swarm_complete",
    "Submit a worker's completion for coordinator review. files_touched may be empty for no-file tasks (research, analysis); start_time is optional and defaults to the submission time. swarmx runs the verification gate and finalizes only after an approved scoped review. Skip flags are rejected.",
    {
      project_key: str("Project key"),
      agent_name: str("Agent name"),
      bead_id: str("Cell ID"),
      summary: str("Completion summary", { minLength: 1 }),
      evaluation: str("Self-evaluation JSON"),
      files_touched: withDescription(
        { type: "array", items: str(), minItems: 0 },
        "List of changed file paths (may be empty for no-file tasks); these paths will be verified",
      ),
      start_time: num(
        "Optional task start timestamp in Unix milliseconds; defaults to the submission time",
        { integer: true, minimum: 0 },
      ),
      verification: arr(
        obj({
          name: str("Verification step name"),
          command: str("Command executed"),
          exit_code: num("Process exit code", { integer: true }),
          output: str("Command output"),
        }, ["name", "command", "exit_code", "output"]),
        "Optional verification commands/results; all steps must pass to produce a receipt",
      ),
      skip_verification: bool("Legacy override; swarmx rejects true and always requires verification"),
      skip_review: bool("Legacy override; swarmx rejects true and always requires coordinator review"),
    },
    ["project_key", "agent_name", "bead_id", "summary"],
  ),
  backend(
    "swarm_record_outcome",
    "Record subtask outcome for implicit feedback scoring",
    {
      bead_id: str("Cell ID"),
      duration_ms: num("Duration in ms", { integer: true, minimum: 0 }),
      error_count: num("Error count", { integer: true, minimum: 0 }),
      retry_count: num("Retry count", { integer: true, minimum: 0 }),
      success: bool("Whether task succeeded"),
      files_touched: arr(str(), "Files modified"),
      criteria: arr(str(), "Evaluation criteria"),
      strategy: enumOf(["file-based", "feature-based", "risk-based"], "Strategy used"),
    },
    ["bead_id", "duration_ms", "success"],
  ),
  backend(
    "swarm_spawn_subtask",
    "Generate a subtask prompt. It does not spawn the worker; dispatch with the V2 subagent tool using the assigned agent ID and cell marker.",
    {
      bead_id: str("Cell ID"),
      epic_id: str("Epic ID"),
      subtask_title: str("Subtask title"),
      subtask_description: str("Description"),
      files: arr(str(), "Files to work on"),
      shared_context: str("Shared context"),
    },
    ["bead_id", "epic_id", "subtask_title", "files"],
  ),
  deprecated(
    "swarm_complete_subtask",
    "Legacy completion handler. V2 workers report completion through swarm_complete or swarm_progress(status=completed).",
    "Absent de swarm 0.63.2 (aucun backend compatible) ; remplacé par swarm_review_feedback puis swarm_complete, ou swarm_progress(status=completed).",
    {
      bead_id: str("Cell ID"),
      task_result: str("Task result JSON"),
      files_touched: arr(str(), "Files modified"),
    },
    ["bead_id", "task_result"],
  ),
  backend(
    "swarm_spawn_retry",
    "Generate a retry prompt for a failed subtask. Used when swarm_review_feedback returns needs_changes — the original worker is dead; spawn a NEW worker with this prompt. Requires the root cause of the failure (failure_reason, failed_command or error_excerpt); it is injected into the prompt and recorded on the mission.",
    {
      bead_id: str("Cell ID"),
      epic_id: str("Epic ID"),
      original_prompt: str("Original task prompt given to the worker"),
      attempt: num("Retry attempt number", { integer: true, minimum: 1 }),
      max_attempts: num("Iteration budget for this cell (default: 3)", {
        integer: true,
        minimum: 1,
      }),
      issues: str("Issues found during review that must be fixed"),
      diff: str("Current git diff of changes"),
      files: arr(str(), "Files to work on"),
      project_path: str("Project path"),
      failure_reason: str(
        "Root cause of the previous failure (required unless failed_command or error_excerpt is given)",
      ),
      failed_command: str("Exact command that failed in the previous attempt"),
      error_excerpt: str("Relevant error output from the previous attempt"),
    },
    ["bead_id", "epic_id", "original_prompt", "attempt", "issues", "files"],
  ),
  backend(
    "swarm_spawn_researcher",
    "Generate a read-only research prompt for a swarm/swarm-researcher cell. This tool does not dispatch; attach the prompt to the assigned cell and use V2 subagent with its exact cell marker.",
    {
      research_id: str("Research ID"),
      epic_id: str("Epic ID"),
      tech_stack: arr(str(), "Technologies to research"),
      project_path: str("Project path"),
      check_upgrades: bool("Check for available upgrades"),
    },
    ["research_id", "epic_id", "tech_stack", "project_path"],
  ),
  backend(
    "swarm_evaluation_prompt",
    "Generate self-evaluation prompt for a completed subtask",
    {
      bead_id: str("Cell ID"),
      subtask_title: str("Subtask title"),
      files_touched: arr(str(), "Files modified"),
    },
    ["bead_id", "subtask_title", "files_touched"],
  ),
  backend(
    "swarm_broadcast",
    "Broadcast context update to all agents working on the same epic",
    {
      project_path: str("Project path"),
      agent_name: str("Agent name"),
      epic_id: str("Epic ID"),
      message: str("Context update message"),
      importance: enumOf(["info", "warning", "blocker"], "Priority level (default: info)"),
      files_affected: arr(str(), "Files this context relates to"),
    },
    ["project_path", "agent_name", "epic_id", "message"],
  ),
];

const WORKTREE_REVIEW_SPECS: readonly ToolSpec[] = [
  backend(
    "swarm_worktree_create",
    "Create a git worktree for isolated task execution. Worker operates in worktree, not main branch.",
    {
      project_path: str("Absolute path to project root"),
      task_id: str("Task/bead ID (e.g., bd-abc123.1)"),
      start_commit: str("Commit SHA to create worktree at (swarm start point)"),
    },
    ["project_path", "task_id", "start_commit"],
  ),
  backend(
    "swarm_worktree_merge",
    "Cherry-pick commits from worktree back to main branch. Call after worker completes.",
    {
      project_path: str("Absolute path to project root"),
      task_id: str("Task/bead ID"),
      start_commit: str("Original start commit (to find new commits)"),
    },
    ["project_path", "task_id"],
  ),
  backend(
    "swarm_worktree_cleanup",
    "Coordinator-only: remove a task worktree after its worker attempt is complete/revoked, or clean all only after the mission ends.",
    {
      project_path: str("Absolute path to project root"),
      task_id: str("Task/bead ID to clean up"),
      cleanup_all: bool("Remove all worktrees for this project"),
    },
    ["project_path"],
  ),
  backend(
    "swarm_worktree_list",
    "List all active worktrees for a project",
    { project_path: str("Absolute path to project root") },
    ["project_path"],
  ),
  backend(
    "swarm_review",
    "Coordinator-only: generate a review prompt with the epic context and a complete diff limited to files_touched paths in the active project. files_touched may be empty for no-file tasks.",
    {
      project_key: str("Canonical active project root"),
      epic_id: str("Epic bead ID"),
      task_id: str("Subtask bead ID to review"),
      files_touched: withDescription(
        { type: "array", items: str(), minItems: 0 },
        "List of changed paths (may be empty for no-file tasks); defaults to the submitted evidence files; review output includes only these files' diff",
      ),
    },
    ["project_key", "epic_id", "task_id"],
  ),
  backend(
    "swarm_review_feedback",
    "Coordinator-only: approve or request changes after swarmx records a complete scoped review diff. Requires a one-use receipt from swarm_review and tracks attempts (max 3).",
    {
      project_key: str("Project path"),
      task_id: str("Subtask bead ID"),
      worker_id: str("Worker agent name (defaults to the bound worker)"),
      status: enumOf(["approved", "needs_changes", "unverifiable"], "Review status"),
      summary: str("Review summary"),
      issues: str("JSON array of ReviewIssue objects (for needs_changes)"),
    },
    ["project_key", "task_id", "status"],
  ),
  backend(
    "swarm_adversarial_review",
    `VDD-style adversarial code review using hostile, fresh-context agent.

Spawns Sarcasmotron - a hyper-critical reviewer with zero tolerance for slop.
Fresh context per review prevents "relationship drift" (becoming lenient over time).

Returns structured critique with verdict:
- APPROVED: Code is solid
- NEEDS_CHANGES: Real issues found
- HALLUCINATING: Adversary invented issues (code is excellent!)

Credit: VDD methodology from https://github.com/Vomikron/VDD
Credit: Chainlink patterns from https://github.com/dollspace-gay/chainlink`,
    { diff: str("Git diff of changes to review"), test_output: str("Test output (optional)") },
    ["diff"],
  ),
];

const SKILLS_SPECS: readonly ToolSpec[] = [
  backend(
    "skills_list",
    "List all available skills from global, project, and bundled sources",
    { source: enumOf(["all", "global", "project", "bundled"], "Filter by source (default: all)") },
  ),
  backend("skills_read", "Read a skill's full content including SKILL.md and references", { name: str("Skill name") }, [
    "name",
  ]),
  backend(
    "skills_use",
    "Get skill content formatted for injection into agent context. Use this when you need to apply a skill's knowledge to the current task.",
    {
      name: str("Skill name"),
      context: str("Optional context about how the skill will be used"),
    },
    ["name"],
  ),
  backend(
    "skills_create",
    "Create a new skill with SKILL.md template",
    {
      name: str("Skill name (kebab-case)"),
      description: str("Brief skill description"),
      scope: enumOf(["global", "project"], "Where to create (default: project)"),
      tags: arr(str(), "Skill tags for discovery"),
    },
    ["name", "description"],
  ),
  backend(
    "skills_update",
    "Update an existing skill's SKILL.md content",
    { name: str("Skill name"), content: str("New SKILL.md content") },
    ["name", "content"],
  ),
  backend("skills_delete", "Delete a skill (project skills only)", { name: str("Skill name") }, ["name"]),
  backend(
    "skills_init",
    "Initialize skills directory in current project",
    { path: str("Custom path (default: .opencode/skills)") },
  ),
  backend(
    "skills_add_script",
    "Add an executable script to a skill",
    {
      skill_name: str("Skill name"),
      script_name: str("Script filename"),
      content: str("Script content"),
      executable: bool("Make executable (default: true)"),
    },
    ["skill_name", "script_name", "content"],
  ),
  backend(
    "skills_execute",
    "Execute a skill's script",
    {
      skill_name: str("Skill name"),
      script_name: str("Script to execute"),
      args: arr(str(), "Script arguments"),
    },
    ["skill_name", "script_name"],
  ),
];

const INSIGHTS_DEPRECATED_SPECS: readonly ToolSpec[] = [
  deprecated(
    "swarm_get_strategy_insights",
    "Get strategy success rates for decomposition planning. Use this when planning task decomposition to see which strategies (file-based, feature-based, risk-based) have historically succeeded or failed. Returns success rates and recommendations based on past swarm outcomes.",
    "Absent de swarm 0.63.2 ; remplacé par swarm_insights (agrégats d'outcomes) puis swarm_select_strategy pour le choix.",
    { task: str("Task description to analyze for strategy recommendation") },
    ["task"],
  ),
  deprecated(
    "swarm_get_file_insights",
    "Get file-specific gotchas for worker context. Use this when assigning files to workers to warn them about historical failure patterns. Queries past outcomes and semantic memory for file-specific learnings (edge cases, common bugs, performance traps).",
    "Absent de swarm 0.63.2 ; remplacé par semantic-memory_find (mémoire sémantique) et swarm_insights (patterns d'échec).",
    { files: arr(str(), "File paths to get insights for") },
    ["files"],
  ),
  deprecated(
    "swarm_get_pattern_insights",
    "Get common failure patterns across swarms. Use this during planning or when debugging stuck swarms to see recurring anti-patterns (type errors, timeouts, conflicts, test failures). Returns top 5 most frequent failure patterns with recommendations.",
    "Absent de swarm 0.63.2 ; remplacé par swarm_insights (patterns d'échec agrégés).",
  ),
];

const CASS_SPECS: readonly ToolSpec[] = [
  backend(
    "cass_search",
    "Search across all AI coding agent histories (Claude, Codex, Cursor, Gemini, Aider, ChatGPT, Cline, OpenCode, Amp, Pi-Agent). Query BEFORE solving problems from scratch - another agent may have already solved it. Returns matching sessions ranked by relevance.",
    {
      query: str("Search query (e.g., 'authentication error Next.js')"),
      agent: str("Filter by agent name (e.g., 'claude', 'cursor')"),
      days: num("Only search sessions from last N days"),
      limit: num("Max results to return (default: 5)"),
      fields: str("Field selection: 'minimal' for compact output (path, line, agent only)"),
    },
    ["query"],
  ),
  backend(
    "cass_view",
    "View a specific conversation/session from search results. Use source_path from cass_search output.",
    {
      path: str("Path to session file (from cass_search results)"),
      line: num("Jump to specific line number"),
    },
    ["path"],
  ),
  backend(
    "cass_expand",
    "Expand context around a specific line in a session. Shows messages before/after.",
    {
      path: str("Path to session file"),
      line: num("Line number to expand around"),
      context: num("Number of lines before/after to show (default: 5)"),
    },
    ["path", "line"],
  ),
  backend(
    "cass_health",
    "Check if cass index is healthy. Exit 0 = ready, Exit 1 = needs indexing. Run this before searching.",
  ),
  backend(
    "cass_index",
    "Build or rebuild the search index. Run this if health check fails or to pick up new sessions.",
    { full: bool("Force full rebuild (default: incremental)") },
  ),
  backend("cass_stats", "Show index statistics - how many sessions, messages, agents indexed."),
];

const HIVEMIND_SPECS: readonly ToolSpec[] = [
  backend(
    "hivemind_store",
    "Record a memory (learnings, decisions, patterns) with metadata and tags. Include WHY, not just WHAT.",
    {
      information: str("The learning, decision, or pattern to store (include context and reasoning)"),
      tags: str("Comma-separated tags for categorization (e.g., 'auth,oauth,tokens')"),
    },
    ["information"],
  ),
  backend(
    "hivemind_find",
    "Search all memories (learnings + sessions) by semantic similarity. Use BEFORE implementing to check if any agent solved it before.",
    {
      query: str("Search query (e.g., 'token refresh race condition')"),
      limit: num("Max results to return (default: 5)"),
      collection: str("Filter by collection: 'default' (learnings), 'claude', 'cursor', etc., or omit for all"),
    },
    ["query"],
  ),
  backend("hivemind_get", "Get specific memory by ID", { id: str("Memory ID (e.g., 'mem_xyz123')") }, ["id"]),
  backend("hivemind_remove", "Delete outdated/incorrect memory", { id: str("Memory ID to remove") }, ["id"]),
  backend(
    "hivemind_validate",
    "Confirm memory is still accurate (resets 90-day decay timer)",
    { id: str("Memory ID to validate") },
    ["id"],
  ),
  backend("hivemind_stats", "Memory statistics and health check (documents, chunks, embeddings)"),
  backend(
    "hivemind_index",
    "Index AI session directories (automatically indexes ~/.config/opencode/sessions, ~/.cursor-tutor, etc.)",
  ),
  backend("hivemind_sync", "Sync learnings to .hive/memories.jsonl for git-backed team sharing"),
];

/**
 * Local tools. Handlers run in-process and throw a typed `LocalToolError` when
 * a dependency is missing, so no caller ever sees a silent fake success.
 *
 * `swarm_subtask_prompt` is deliberately served locally even though the CLI
 * 0.63.2 also exposes a backend by that name: the worker marker and protocol
 * deduplication must hold whatever the CLI does, so swarmx owns the rendering.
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
    "Generate the assigned cell's V2 subagent prompt. Embeds the worker protocol exactly once; fails closed with a load-or-stop instruction when the host cannot supply it. Requires at least one file path and does not dispatch.",
    {
      agent_name: str("Agent name"),
      bead_id: str("Cell ID"),
      epic_id: str("Epic ID"),
      subtask_title: str("Subtask title"),
      subtask_description: str("Description"),
      files: arr(str(), "Files to work on"),
      shared_context: str("Shared context"),
    },
    ["agent_name", "bead_id", "epic_id", "subtask_title", "files"],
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
    "Coordinator-only: cancel a pending completion without a review receipt. Requires an explicit reason; preserves history and frees the cell for retry or blocked.",
    { bead_id: str("Cell ID"), reason: str("Cancellation reason", { minLength: 1 }) },
    ["bead_id", "reason"],
  ),
  local(
    "swarm_reconcile",
    "Coordinator-only: finish units stuck in PUBLISHING or RETURNING. Drains their effects, finalizes when every mandatory effect succeeded, and reports the next action. Returns {units: []} when nothing is stuck.",
    { cell_id: str("Cell ID to reconcile (defaults to every stuck unit of the mission)") },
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
      decisions: obj(
        {
          agent: str("Chosen agent id"),
          reason: str("Why this agent (non-blank)"),
        },
        ["agent", "reason"],
      ),
    },
    [],
  ),
];

/**
 * Proxied specs: every tool served by the backend CLI, in registration order.
 *
 * This is the data other modules and tests count from — never a literal.
 */
export const PROXIED_SPECS: readonly ToolSpec[] = Object.freeze([
  ...HIVE_SPECS,
  ...SWARM_MAIL_SPECS,
  ...STRUCTURED_SPECS,
  ...SWARM_SPECS,
  ...WORKTREE_REVIEW_SPECS,
  ...SKILLS_SPECS,
  ...INSIGHTS_DEPRECATED_SPECS,
  ...CASS_SPECS,
  ...HIVEMIND_SPECS,
]);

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
