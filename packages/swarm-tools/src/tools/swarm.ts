/**
 * Swarm coordination tool definitions — decomposition, progress, review.
 */
import type { SwarmToolDefinition } from "./types.js";

export const SWARM_COORDINATION_TOOLS: SwarmToolDefinition[] = [
  {
    name: "swarm_decompose",
    label: "Swarm Decompose",
    description: "Generate decomposition prompt for parallel subtasks",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "Task to decompose (required)" },
        context: { type: "string", description: "Additional context" },
        query_cass: { type: "boolean", description: "Query hivemind for similar tasks" },
      },
      required: ["task"],
      additionalProperties: false,
    },
  },
  {
    name: "swarm_status",
    label: "Swarm Status",
    description: "Get status of a swarm by epic ID",
    parameters: {
      type: "object",
      properties: {
        epic_id: { type: "string", description: "Epic ID (required)" },
        project_key: { type: "string", description: "Project key (required)" },
      },
      required: ["epic_id", "project_key"],
      additionalProperties: false,
    },
  },
  {
    name: "swarm_spawn_subtask",
    label: "Swarm Spawn Subtask",
    description: "Prepare a subtask for spawning with agent mail tracking",
    parameters: {
      type: "object",
      properties: {
        bead_id: { type: "string", description: "Bead/cell ID (required)" },
        epic_id: { type: "string", description: "Epic ID (required)" },
        subtask_title: { type: "string", description: "Subtask title (required)" },
        files: { type: "string", description: "Files to work on (JSON array, required)" },
        subtask_description: { type: "string", description: "Subtask description" },
        project_path: { type: "string", description: "Project path" },
        shared_context: { type: "string", description: "Shared context for worker" },
      },
      required: ["bead_id", "epic_id", "subtask_title", "files"],
      additionalProperties: false,
    },
  },
  {
    name: "swarm_progress",
    label: "Swarm Progress",
    description: "Report progress on a subtask to coordinator",
    parameters: {
      type: "object",
      properties: {
        project_key: { type: "string", description: "Project key (required)" },
        agent_name: { type: "string", description: "Agent name (required)" },
        bead_id: { type: "string", description: "Bead/cell ID (required)" },
        status: { type: "string", description: "Status: in_progress, blocked, completed, failed (required)" },
        progress_percent: { type: "number", description: "Progress percentage" },
        message: { type: "string", description: "Status message" },
        files_touched: { type: "string", description: "Files touched (JSON array)" },
      },
      required: ["project_key", "agent_name", "bead_id", "status"],
      additionalProperties: false,
    },
  },
  {
    name: "swarm_complete",
    label: "Swarm Complete",
    description: "Mark subtask complete with verification gate",
    parameters: {
      type: "object",
      properties: {
        project_key: { type: "string", description: "Project key (required)" },
        agent_name: { type: "string", description: "Agent name (required)" },
        bead_id: { type: "string", description: "Bead/cell ID (required)" },
        summary: { type: "string", description: "Work summary (required)" },
        start_time: { type: "number", description: "Start timestamp (optional; defaults to the work-unit assignment time, unit.created_at)" },
        files_touched: { type: "string", description: "Files touched (JSON array)" },
        skip_verification: { type: "boolean", description: "Skip verification gate" },
        operation_id: { type: "string", description: "Idempotent completion identity persisted on the closed cell" },
      },
      required: ["project_key", "agent_name", "bead_id", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "swarm_plan_prompt",
    label: "Swarm Plan Prompt",
    description: "Generate strategy-specific decomposition prompt with hivemind context",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "Task to plan (required)" },
        strategy: { type: "string", description: "Strategy: file-based, feature-based, risk-based, auto" },
        context: { type: "string", description: "Additional context" },
        query_cass: { type: "boolean", description: "Query hivemind for similar tasks" },
        cass_limit: { type: "number", description: "Max hivemind results" },
        include_skills: { type: "boolean", description: "Include skill recommendations" },
      },
      required: ["task"],
      additionalProperties: false,
    },
  },
  {
    name: "swarm_validate_decomposition",
    label: "Swarm Validate Decomposition",
    description: "Validate decomposition JSON before creating epic - checks file conflicts and dependencies",
    parameters: {
      type: "object",
      properties: {
        response: { type: "string", description: "JSON string with {epic: {title, description}, subtasks: [{title, files, dependencies}]} (required)" },
        task: { type: "string", description: "Original task description" },
        strategy: { type: "string", description: "Strategy used: file-based, feature-based, risk-based, auto" },
        project_path: { type: "string", description: "Project path for file validation" },
        epic_id: { type: "string", description: "Existing epic ID if updating" },
        context: { type: "string", description: "Additional context" },
      },
      required: ["response"],
      additionalProperties: false,
    },
  },
  {
    name: "swarm_review",
    label: "Swarm Review",
    description: "Generate a review prompt for a completed subtask with epic context and diff",
    parameters: {
      type: "object",
      properties: {
        project_key: { type: "string", description: "Project key (required)" },
        epic_id: { type: "string", description: "Epic ID (required)" },
        task_id: { type: "string", description: "Task/cell ID (required)" },
        files_touched: { type: "string", description: "Files touched (JSON array)" },
      },
      required: ["project_key", "epic_id", "task_id"],
      additionalProperties: false,
    },
  },
  {
    name: "swarm_review_feedback",
    label: "Swarm Review Feedback",
    description: "Send review feedback to a worker - tracks attempts (max 3 rejections)",
    parameters: {
      type: "object",
      properties: {
        project_key: { type: "string", description: "Project key (required)" },
        task_id: { type: "string", description: "Task/cell ID (required)" },
        worker_id: { type: "string", description: "Worker agent ID (required)" },
        status: { type: "string", description: "Review status: approved, needs_changes (required)" },
        summary: { type: "string", description: "Review summary" },
        issues: { type: "string", description: "Issues to address if needs_changes" },
        operation_id: { type: "string", description: "Optional idempotency key forwarded unchanged" },
      },
      required: ["project_key", "task_id", "worker_id", "status"],
      additionalProperties: false,
    },
  },
];
