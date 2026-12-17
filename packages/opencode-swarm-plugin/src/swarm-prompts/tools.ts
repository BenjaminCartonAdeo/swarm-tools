/**
 * Swarm Prompts — tool definitions
 *
 * Tools that generate prompts for spawned agents.
 */
import { tool } from "@opencode-ai/plugin";
import { captureCoordinatorEvent } from "../eval-capture.js";
import { traceWorkerSpawn } from "../decision-trace-integration.js";
import { STRATEGY_DECOMPOSITION_PROMPT } from "./decomposition.js";
import { formatSubtaskPrompt, formatSubtaskPromptV2, formatEvaluationPrompt } from "./worker.js";
import { formatResearcherPrompt, COORDINATOR_POST_WORKER_CHECKLIST } from "./coordinator.js";
import { formatAuditPrompt } from "./review.js";
import { getPromptInsights } from "./insights.js";
// ============================================================================
// Tool Definitions
// ============================================================================

/**
 * Generate subtask prompt for a spawned agent
 */
export const swarm_subtask_prompt = tool({
  description: "Generate the prompt for a spawned subtask agent",
  args: {
    agent_name: tool.schema.string().describe("Agent Mail name for the agent"),
    bead_id: tool.schema.string().describe("Subtask bead ID"),
    epic_id: tool.schema.string().describe("Epic bead ID"),
    subtask_title: tool.schema.string().describe("Subtask title"),
    subtask_description: tool.schema
      .string()
      .optional()
      .describe("Detailed subtask instructions"),
    files: tool.schema
      .array(tool.schema.string())
      .describe("Files assigned to this subtask"),
    shared_context: tool.schema
      .string()
      .optional()
      .describe("Context shared across all agents"),
    project_path: tool.schema
      .string()
      .optional()
      .describe("Absolute project path for swarmmail_init"),
  },
  async execute(args) {
    const prompt = formatSubtaskPrompt({
      agent_name: args.agent_name,
      bead_id: args.bead_id,
      epic_id: args.epic_id,
      subtask_title: args.subtask_title,
      subtask_description: args.subtask_description || "",
      files: args.files,
      shared_context: args.shared_context,
    });

    return prompt;
  },
});

/**
 * Prepare a subtask for spawning with Task tool (V2 prompt)
 *
 * Generates a streamlined prompt that tells agents to USE Agent Mail and hive tracking.
 * Returns JSON that can be directly used with Task tool.
 */
export const swarm_spawn_subtask = tool({
  description:
    "Prepare a subtask for spawning. Returns prompt with Agent Mail/hive tracking instructions. IMPORTANT: Pass project_path for swarmmail_init. Automatically selects appropriate model based on file types.",
  args: {
    bead_id: tool.schema.string().describe("Subtask bead ID"),
    epic_id: tool.schema.string().describe("Parent epic bead ID"),
    subtask_title: tool.schema.string().describe("Subtask title"),
    subtask_description: tool.schema
      .string()
      .optional()
      .describe("Detailed subtask instructions"),
    files: tool.schema
      .array(tool.schema.string())
      .describe("Files assigned to this subtask"),
    shared_context: tool.schema
      .string()
      .optional()
      .describe("Context shared across all agents"),
    project_path: tool.schema
      .string()
      .optional()
      .describe(
        "Absolute project path for swarmmail_init (REQUIRED for tracking)",
      ),
    recovery_context: tool.schema
      .object({
        shared_context: tool.schema.string().optional(),
        skills_to_load: tool.schema.array(tool.schema.string()).optional(),
        coordinator_notes: tool.schema.string().optional(),
      })
      .optional()
      .describe("Recovery context from checkpoint compaction"),
    model: tool.schema
      .string()
      .optional()
      .describe("Optional explicit model override (auto-selected if not provided)"),
  },
  async execute(args, _ctx) {
    const prompt = await formatSubtaskPromptV2({
      bead_id: args.bead_id,
      epic_id: args.epic_id,
      subtask_title: args.subtask_title,
      subtask_description: args.subtask_description || "",
      files: args.files,
      shared_context: args.shared_context,
      project_path: args.project_path,
      recovery_context: args.recovery_context,
      model: args.model,
    });

    // Import selectWorkerModel at function scope to avoid circular dependencies
    const { selectWorkerModel } = await import("../model-selection.js");
    
    // Create a mock subtask for model selection
    const subtask = {
      title: args.subtask_title,
      description: args.subtask_description || "",
      files: args.files,
      estimated_effort: "medium" as const,
      risks: [],
      model: args.model,
    };
    
    // Use placeholder config - actual config should be passed from coordinator
    // For now, we use reasonable defaults
    const config = {
      primaryModel: "anthropic/claude-sonnet-4-5",
      liteModel: "opencode-go/deepseek-v4.1-flash",
    };
    
    const selectedModel = selectWorkerModel(subtask, config);

    // Generate post-completion instructions for coordinator
    const filesJoined = args.files.map(f => `"${f}"`).join(", ");
    const postCompletionInstructions = COORDINATOR_POST_WORKER_CHECKLIST
      .replace(/{project_key}/g, args.project_path || "$PWD")
      .replace(/{epic_id}/g, args.epic_id)
      .replace(/{task_id}/g, args.bead_id)
      .replace(/{files_touched}/g, filesJoined)
      .replace(/{worker_id}/g, "worker");  // Will be filled by actual worker name

    // Capture worker spawn decision (legacy eval capture)
    try {
      captureCoordinatorEvent({
        session_id: _ctx.sessionID || "unknown",
        epic_id: args.epic_id,
        timestamp: new Date().toISOString(),
        event_type: "DECISION",
        decision_type: "worker_spawned",
        payload: {
          bead_id: args.bead_id,
          files: args.files,
          worker_model: selectedModel,
        },
      });
    } catch (error) {
      // Non-fatal - don't block spawn if capture fails
      console.warn("[swarm_spawn_subtask] Failed to capture worker_spawned:", error);
    }

    // Capture decision trace (new context graph architecture)
    try {
      await traceWorkerSpawn({
        projectKey: args.project_path || process.cwd(),
        agentName: "coordinator",
        epicId: args.epic_id,
        beadId: args.bead_id,
        workerName: "worker", // Will be set at swarmmail_init
        subtaskTitle: args.subtask_title,
        files: args.files,
        model: selectedModel,
        spawnOrder: 0, // TODO: Query existing worker_spawned events for this epic
        isParallel: false, // TODO: Detect from coordinator strategy
        rationale: args.subtask_description || `Spawning worker for: ${args.subtask_title}`,
      });
    } catch (error) {
      // Non-fatal - don't block spawn if trace fails
      console.warn("[swarm_spawn_subtask] Failed to trace worker_spawn:", error);
    }

    // Emit WorkerSpawnedEvent for lifecycle tracking
    if (args.project_path) {
      try {
        const { createEvent, appendEvent } = await import("swarm-mail");
        // Track spawn order globally - simple incrementing counter
        // In production, this should query existing events to get accurate order
        const spawnOrder = 0; // TODO: Query existing worker_spawned events for this epic
        const workerSpawnedEvent = createEvent("worker_spawned", {
          project_key: args.project_path,
          epic_id: args.epic_id,
          bead_id: args.bead_id,
          worker_agent: "worker", // Worker name will be set at swarmmail_init
          subtask_title: args.subtask_title,
          files_assigned: args.files,
          spawn_order: spawnOrder,
          is_parallel: false, // TODO: Detect from coordinator strategy
        });
        await appendEvent(workerSpawnedEvent, args.project_path);
      } catch (error) {
        // Non-fatal - log and continue
        console.warn("[swarm_spawn_subtask] Failed to emit WorkerSpawnedEvent:", error);
      }
    }

    return JSON.stringify(
      {
        prompt,
        bead_id: args.bead_id,
        epic_id: args.epic_id,
        files: args.files,
        project_path: args.project_path,
        recovery_context: args.recovery_context,
        recommended_model: selectedModel,
        post_completion_instructions: postCompletionInstructions,
      },
      null,
      2,
    );
  },
});

/**
 * Prepare a researcher task for spawning with Task tool
 * 
 * Generates a prompt that tells the researcher to fetch documentation for specific technologies.
 * Returns JSON that can be directly used with Task tool.
 */
export const swarm_spawn_researcher = tool({
  description:
    "Prepare a research task for spawning. Returns prompt for gathering technology documentation. Researcher fetches docs and stores findings in hivemind.",
  args: {
    research_id: tool.schema.string().describe("Unique ID for this research task"),
    epic_id: tool.schema.string().describe("Parent epic ID"),
    cell_kind: tool.schema
      .enum(["research", "audit"])
      .optional()
      .describe("Type of read-only work to prepare: documentation research or code audit"),
    tech_stack: tool.schema
      .array(tool.schema.string())
      .describe("Explicit list of technologies to research (from coordinator)"),
    project_path: tool.schema
      .string()
      .describe("Absolute project path for swarmmail_init"),
    check_upgrades: tool.schema
      .boolean()
      .optional()
      .describe("If true, compare installed vs latest versions (default: false)"),
  },
  async execute(args) {
    const cellKind = args.cell_kind ?? "research";
    const prompt = cellKind === "audit"
      ? formatAuditPrompt({
          audit_id: args.research_id,
          epic_id: args.epic_id,
          targets: args.tech_stack,
          project_path: args.project_path,
        })
      : formatResearcherPrompt({
          research_id: args.research_id,
          epic_id: args.epic_id,
          tech_stack: args.tech_stack,
          project_path: args.project_path,
          check_upgrades: args.check_upgrades ?? false,
        });

    return JSON.stringify(
      {
        prompt,
        research_id: args.research_id,
        epic_id: args.epic_id,
        cell_kind: cellKind,
        tech_stack: args.tech_stack,
        project_path: args.project_path,
        check_upgrades: args.check_upgrades ?? false,
        subagent_type: "swarm-researcher",
        expected_output: cellKind === "audit"
          ? {
              findings: [
                {
                  severity: "high|medium|low",
                  file: "string",
                  line: "number",
                  requirement: "string",
                  evidence: "string",
                },
              ],
              verdict: "pass|fail",
              summary: "string",
            }
          : {
              technologies: [
                {
                  name: "string",
                  installed_version: "string",
                  latest_version: "string | null",
                  key_patterns: ["string"],
                  gotchas: ["string"],
                  breaking_changes: ["string"],
                  memory_id: "string",
                },
              ],
              summary: "string",
            },
      },
      null,
      2,
    );
  },
});

/**
 * Detect a retry envelope produced by `swarm_spawn_retry`.
 *
 * The header is anchored at line start so incidental mentions of
 * "RETRY ATTEMPT" inside task text do not trigger unwrapping.
 */
const RETRY_ENVELOPE_HEADER = /^⚠️ \*\*RETRY ATTEMPT/m;
const RETRY_ORIGINAL_TASK_MARKER = /^## ORIGINAL TASK[ \t]*$/m;
const RETRY_YOUR_MISSION_MARKER = /^## YOUR MISSION[ \t]*$/gm;
const RETRY_UNWRAP_MAX_DEPTH = 10;

/**
 * Strip retry envelopes that were embedded as the "original task".
 *
 * Coordinators sometimes retry a retry, passing the previous retry prompt as
 * `original_prompt`. Embedding that verbatim nests envelopes (and duplicates
 * every stale `## ISSUES FROM PREVIOUS ATTEMPT` section), which bloats the
 * prompt and buries the real task. Unwrapping keeps exactly one envelope.
 *
 * Returns the input unchanged when it carries no retry envelope or when the
 * envelope is malformed. Recursion is capped to avoid pathological input.
 */
function unwrapRetryPrompt(prompt: string, depth = 0): string {
  if (depth >= RETRY_UNWRAP_MAX_DEPTH) {
    return prompt;
  }
  if (!RETRY_ENVELOPE_HEADER.test(prompt)) {
    return prompt;
  }

  const startMatch = RETRY_ORIGINAL_TASK_MARKER.exec(prompt);
  if (!startMatch) {
    return prompt;
  }
  const bodyStart = startMatch.index + startMatch[0].length;

  // Use the LAST "## YOUR MISSION" so a task body that itself contains that
  // header is not truncated; for a single well-formed envelope this is the
  // same marker as "the next one".
  const missionIndexes = [...prompt.matchAll(RETRY_YOUR_MISSION_MARKER)]
    .map((match) => match.index)
    .filter((index) => index > bodyStart);
  const bodyEnd = missionIndexes[missionIndexes.length - 1];
  if (bodyEnd === undefined) {
    return prompt;
  }

  const body = prompt.slice(bodyStart, bodyEnd).trim();
  if (!body) {
    return prompt;
  }

  return unwrapRetryPrompt(body, depth + 1);
}

/**
 * Generate retry prompt for a worker that needs to fix issues from review feedback
 * 
 * Coordinators use this when swarm_review_feedback returns "needs_changes".
 * Creates a new worker spawn with context about what went wrong and what to fix.
 */
export const swarm_spawn_retry = tool({
  description:
    "Generate retry prompt for a worker that failed review. Includes issues from previous attempt, diff if provided, and standard worker contract.",
  args: {
    bead_id: tool.schema.string().describe("Original subtask bead ID"),
    epic_id: tool.schema.string().describe("Parent epic bead ID"),
    original_prompt: tool.schema.string().describe("The prompt given to failed worker"),
    attempt: tool.schema.number().int().min(1).max(3).describe("Current attempt number (1, 2, or 3)"),
    max_attempts: tool.schema
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Iteration budget for this cell (default: 3) — the retry ceiling comes from the mission budget, never a literal"),
    issues: tool.schema.string().describe("JSON array of ReviewIssue objects from swarm_review_feedback"),
    diff: tool.schema
      .string()
      .optional()
      .describe("Git diff of previous changes"),
    files: tool.schema
      .array(tool.schema.string())
      .describe("Files to modify (from original subtask)"),
    project_path: tool.schema
      .string()
      .optional()
      .describe("Absolute project path for swarmmail_init"),
  },
  async execute(args) {
    // Validate attempt number
    if (args.attempt > 3) {
      throw new Error(
        `Retry attempt ${args.attempt} exceeds maximum of 3. After 3 failures, task should be marked blocked.`,
      );
    }

    // Parse issues
    let issuesArray: Array<{
      file: string;
      line: number;
      issue: string;
      suggestion: string;
    }> = [];
    try {
      issuesArray = JSON.parse(args.issues);
    } catch (e) {
      // If issues is not valid JSON, treat as empty array
      issuesArray = [];
    }

    // Format issues section
    const issuesSection = issuesArray.length > 0
      ? `## ISSUES FROM PREVIOUS ATTEMPT

The previous attempt had the following issues that need to be fixed:

${issuesArray
  .map(
    (issue, idx) =>
      `**${idx + 1}. ${issue.file}:${issue.line}**
   - **Issue**: ${issue.issue}
   - **Suggestion**: ${issue.suggestion}`,
  )
  .join("\n\n")}

**Critical**: Fix these issues while preserving any working changes from the previous attempt.`
      : "";

    // Format diff section
    const diffSection = args.diff
      ? `## PREVIOUS ATTEMPT

Here's what was tried in the previous attempt:

\`\`\`diff
${args.diff}
\`\`\`

Review this carefully - some changes may be correct and should be preserved.`
      : "";

    // Build the retry prompt — the ceiling comes from the mission budget.
    const maxAttempts = args.max_attempts ?? 3;
    // A retry of a retry passes the previous retry prompt as original_prompt.
    // Unwrap it so this envelope is not nested inside the previous one.
    const originalPrompt = unwrapRetryPrompt(args.original_prompt);
    const retryPrompt = `⚠️ **RETRY ATTEMPT ${args.attempt}/${maxAttempts}**

This is a retry of a previously attempted subtask. The coordinator reviewed the previous attempt and found issues that need to be fixed.

${issuesSection}

${diffSection}

## ORIGINAL TASK

${originalPrompt}

## YOUR MISSION

1. **Understand what went wrong** - Read the issues carefully
2. **Fix the specific problems** - Address each issue listed above
3. **Preserve working code** - Don't throw away correct changes from previous attempt
4. **Follow the standard worker contract** - See below

## MANDATORY WORKER CONTRACT

### Step 1: Initialize (REQUIRED FIRST)
\`\`\`
swarmmail_init(project_path="${args.project_path || "$PWD"}", task_description="${args.bead_id}: Retry ${args.attempt}/${maxAttempts}")
\`\`\`

### Step 2: Reserve Files
\`\`\`
swarmmail_reserve(
  paths=${JSON.stringify(args.files)},
  reason="${args.bead_id}: Retry attempt ${args.attempt}",
  exclusive=true
)
\`\`\`

### Step 3: Fix the Issues
- Address each issue listed above
- Run tests to verify fixes
- Don't introduce new bugs

### Step 4: Complete
\`\`\`
swarm_complete(
  project_key="${args.project_path || "$PWD"}",
  agent_name="<your-agent-name>",
  bead_id="${args.bead_id}",
  summary="Fixed issues from review: <brief summary>",
  files_touched=[<files you modified>]
)
\`\`\`

**Remember**: This is attempt ${args.attempt} of ${maxAttempts}. If this fails review again, there may be an architectural problem that needs human intervention.

Begin work now.`;

    return JSON.stringify(
      {
        prompt: retryPrompt,
        bead_id: args.bead_id,
        attempt: args.attempt,
        max_attempts: maxAttempts,
        files: args.files,
        issues_count: issuesArray.length,
      },
      null,
      2,
    );
  },
});

/**
 * Generate self-evaluation prompt
 */
export const swarm_evaluation_prompt = tool({
  description: "Generate self-evaluation prompt for a completed subtask",
  args: {
    bead_id: tool.schema.string().describe("Subtask bead ID"),
    subtask_title: tool.schema.string().describe("Subtask title"),
    files_touched: tool.schema
      .array(tool.schema.string())
      .describe("Files that were modified"),
  },
  async execute(args) {
    const prompt = formatEvaluationPrompt({
      bead_id: args.bead_id,
      subtask_title: args.subtask_title,
      files_touched: args.files_touched,
    });

    return JSON.stringify(
      {
        prompt,
        expected_schema: "Evaluation",
        schema_hint: {
          passed: "boolean",
          criteria: {
            type_safe: { passed: "boolean", feedback: "string" },
            no_bugs: { passed: "boolean", feedback: "string" },
            patterns: { passed: "boolean", feedback: "string" },
            readable: { passed: "boolean", feedback: "string" },
          },
          overall_feedback: "string",
          retry_suggestion: "string | null",
        },
      },
      null,
      2,
    );
  },
});

/**
 * Generate a strategy-specific planning prompt
 *
 * Higher-level than swarm_decompose - includes strategy selection and guidelines.
 * Use this when you want the full planning experience with strategy-specific advice.
 */
export const swarm_plan_prompt = tool({
  description:
    "Generate strategy-specific decomposition prompt. Auto-selects strategy or uses provided one. Queries Hivemind sessions for similar tasks.",
  args: {
    task: tool.schema.string().min(1).describe("Task description to decompose"),
    strategy: tool.schema
      .enum(["file-based", "feature-based", "risk-based", "auto"])
      .optional()
      .describe("Decomposition strategy (default: auto-detect)"),
    context: tool.schema
      .string()
      .optional()
      .describe("Additional context (codebase info, constraints, etc.)"),
    query_cass: tool.schema
      .boolean()
      .optional()
      .describe("Query Hivemind sessions for similar past tasks (default: true)"),
    cass_limit: tool.schema
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Max Hivemind session results to include (default: 3)"),
    include_skills: tool.schema
      .boolean()
      .optional()
      .describe("Include available skills in context (default: true)"),
  },
  async execute(args) {
    // Import needed modules dynamically
    const { selectStrategy, formatStrategyGuidelines, STRATEGIES } =
      await import("../swarm-strategies");
    const { formatMemoryQueryForDecomposition } = await import("../learning");
    const { listSkills, getSkillsContextForSwarm, findRelevantSkills } =
      await import("../skills");

    // Select strategy
    type StrategyName =
      | "file-based"
      | "feature-based"
      | "risk-based"
      | "research-based";
    let selectedStrategy: StrategyName;
    let strategyReasoning: string;

    if (args.strategy && args.strategy !== "auto") {
      selectedStrategy = args.strategy as StrategyName;
      strategyReasoning = `User-specified strategy: ${selectedStrategy}`;
    } else {
      const selection = await selectStrategy(args.task);
      selectedStrategy = selection.strategy;
      strategyReasoning = selection.reasoning;
    }

    // Fetch skills context
    let skillsContext = "";
    let skillsInfo: { included: boolean; count?: number; relevant?: string[] } =
      {
        included: false,
      };

    if (args.include_skills !== false) {
      const allSkills = await listSkills();
      if (allSkills.length > 0) {
        skillsContext = await getSkillsContextForSwarm();
        const relevantSkills = await findRelevantSkills(args.task);
        skillsInfo = {
          included: true,
          count: allSkills.length,
          relevant: relevantSkills,
        };

        // Add suggestion for relevant skills
        if (relevantSkills.length > 0) {
          skillsContext += `\n\n**Suggested skills for this task**: ${relevantSkills.join(", ")}`;
        }
      }
    }

    // Fetch swarm insights (strategy success rates, anti-patterns)
    const insights = await getPromptInsights({ role: "coordinator" });

    // Format strategy guidelines
    const strategyGuidelines = formatStrategyGuidelines(selectedStrategy);

    // Combine user context and insights
    const contextSection = args.context
      ? `## Additional Context\n${args.context}\n\n${insights}`
      : insights
        ? `## Additional Context\n(none provided)\n\n${insights}`
        : "## Additional Context\n(none provided)";

    // Build the prompt (without Hivemind history - we'll let the module handle that)
    const prompt = STRATEGY_DECOMPOSITION_PROMPT.replace("{task}", args.task)
      .replace("{strategy_guidelines}", strategyGuidelines)
      .replace("{context_section}", contextSection)
      .replace("{hivemind_history}", "") // Empty for now
      .replace("{skills_context}", skillsContext || "");

    return JSON.stringify(
      {
        prompt,
        strategy: {
          selected: selectedStrategy,
          reasoning: strategyReasoning,
          guidelines:
            STRATEGIES[selectedStrategy as keyof typeof STRATEGIES].guidelines,
          anti_patterns:
            STRATEGIES[selectedStrategy as keyof typeof STRATEGIES]
              .antiPatterns,
        },
        expected_schema: "CellTree",
        schema_hint: {
          epic: { title: "string", description: "string?" },
          subtasks: [
            {
              title: "string",
              description: "string?",
              files: "string[]",
              dependencies: "number[]",
              estimated_complexity: "1-5",
            },
          ],
        },
        validation_note:
          "Parse agent response as JSON and validate with swarm_validate_decomposition",
        skills: skillsInfo,
        // Add semantic-memory query instruction
        memory_query: formatMemoryQueryForDecomposition(args.task, 3),
      },
      null,
      2,
    );
  },
});

export const promptTools = {
  swarm_subtask_prompt,
  swarm_spawn_subtask,
  swarm_spawn_researcher,
  swarm_spawn_retry,
  swarm_evaluation_prompt,
  swarm_plan_prompt,
};
