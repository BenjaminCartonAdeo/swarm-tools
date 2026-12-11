/**
 * Swarm Decompose — decomposition tools
 *
 * swarm_decompose, swarm_validate_decomposition, swarm_delegate_planning.
 */
import { tool } from "@opencode-ai/plugin";
import { z } from "zod";
import { CellTreeSchema } from "../schemas";
import { captureCoordinatorEvent } from "../eval-capture.js";
import { traceStrategySelection } from "../decision-trace-integration.js";
import type { DecompositionStrategy } from "../swarm-strategies";
import {
  detectFileConflicts,
  detectInstructionConflicts,
} from "./conflicts.js";
import {
  DECOMPOSITION_PROMPT,
  STRATEGY_DECOMPOSITION_PROMPT,
} from "./prompts.js";
import { queryCassHistory, formatCassHistoryForPrompt } from "./cass.js";
// ============================================================================
// Tool Definitions
// ============================================================================

/**
 * Decompose a task into a bead tree
 *
 * This is a PROMPT tool - it returns a prompt for the agent to respond to.
 * The agent's response (JSON) should be validated with CellTreeSchema.
 *
 * Optionally queries CASS for similar past tasks to inform decomposition.
 */
export const swarm_decompose = tool({
  description:
    "Generate decomposition prompt for breaking task into parallelizable subtasks. REQUIRED: task (the work to decompose). Returns a prompt - use it to plan subtasks, then validate with swarm_validate_decomposition, then create with hive_create_epic.",
  args: {
    task: tool.schema.string().min(1).describe("Task description (e.g., 'Add user authentication with login/logout')"),
    context: tool.schema
      .string()
      .optional()
      .describe("Additional context (codebase info, constraints, etc.)"),
    query_cass: tool.schema
      .boolean()
      .optional()
      .describe("Query CASS for similar past tasks (default: true)"),
    cass_limit: tool.schema
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Max CASS results to include (default: 3)"),
  },
  async execute(args) {
    // Validate required parameter
    if (!args.task) {
      return JSON.stringify({
        success: false,
        error: "Missing required parameter: task",
        hint: "swarm_decompose generates a decomposition prompt for breaking a task into parallelizable subtasks.",
        example: {
          task: "Implement user authentication with login, logout, and session management",
          context: "This is a Next.js app using Prisma for database access",
          query_cass: true,
        },
        tip: "Provide a clear task description. The tool will generate a prompt for decomposition and optionally query past similar tasks for patterns.",
      }, null, 2);
    }

    // Import needed modules
    const { formatMemoryQueryForDecomposition } = await import("../learning");

    // Query CASS for similar past tasks
    let cassContext = "";
    let cassResultInfo: {
      queried: boolean;
      results_found?: number;
      included_in_context?: boolean;
      reason?: string;
    };

    if (args.query_cass !== false) {
      const cassResult = await queryCassHistory(
        args.task,
        args.cass_limit ?? 3,
      );
      if (cassResult.status === "success") {
        cassContext = formatCassHistoryForPrompt(cassResult.data);
        cassResultInfo = {
          queried: true,
          results_found: cassResult.data.results.length,
          included_in_context: true,
        };
      } else {
        cassResultInfo = {
          queried: true,
          results_found: 0,
          included_in_context: false,
          reason: cassResult.status,
        };
      }
    } else {
      cassResultInfo = { queried: false, reason: "disabled" };
    }

    // Combine user context with CASS history
    const fullContext = [args.context, cassContext]
      .filter(Boolean)
      .join("\n\n");

    // Format the decomposition prompt
    const contextSection = fullContext
      ? `## Additional Context\n${fullContext}`
      : "## Additional Context\n(none provided)";

    const prompt = DECOMPOSITION_PROMPT.replace("{task}", args.task)
      .replace("{context_section}", contextSection);

    // Return the prompt and schema info for the caller
    return JSON.stringify(
      {
        prompt,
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
          "Parse agent response as JSON and validate with CellTreeSchema from schemas/bead.ts",
        cass_history: cassResultInfo,
        // Add semantic-memory query instruction
        memory_query: formatMemoryQueryForDecomposition(args.task, 3),
      },
      null,
      2,
    );
  },
});

/**
 * Validate a decomposition response from an agent
 *
 * Use this after the agent responds to swarm:decompose to validate the structure.
 */
export const swarm_validate_decomposition = tool({
  description: "Validate decomposition JSON before creating epic. REQUIRED: response (JSON string with {epic: {title, description}, subtasks: [{title, files, dependencies}]}). Checks for file conflicts and valid dependencies. Call after planning, before hive_create_epic.",
  args: {
    response: tool.schema
      .string()
      .describe("JSON string with epic and subtasks (see example in error hint)"),
    project_path: tool.schema
      .string()
      .optional()
      .describe("Project path for eval capture"),
    task: tool.schema
      .string()
      .optional()
      .describe("Original task description for eval capture"),
    context: tool.schema
      .string()
      .optional()
      .describe("Context provided for decomposition"),
    strategy: tool.schema
      .enum(["file-based", "feature-based", "risk-based", "auto"])
      .optional()
      .describe("Decomposition strategy used"),
    epic_id: tool.schema
      .string()
      .optional()
      .describe("Epic ID for eval capture"),
  },
  async execute(args) {
    // Validate required parameter
    if (!args.response) {
      return JSON.stringify({
        success: false,
        valid: false,
        error: "Missing required parameter: response",
        hint: "swarm_validate_decomposition validates a decomposition JSON. Pass the decomposition output as the 'response' parameter.",
        example: {
          response: JSON.stringify({
            epic: { title: "Epic title", description: "Epic description" },
            subtasks: [
              { title: "Subtask 1", description: "...", files: ["src/file.ts"], dependencies: [] },
            ],
          }),
          project_path: "/path/to/project",
          task: "Original task description",
        },
        tip: "This tool validates the JSON output from your decomposition planning. The 'response' should be a JSON string matching CellTreeSchema.",
      }, null, 2);
    }

    try {
      // Handle both string and object inputs (MCP may pass already-parsed objects)
      let parsed: unknown;
      if (typeof args.response === "string") {
        parsed = JSON.parse(args.response);
        // Handle double-stringified edge case
        if (typeof parsed === "string") {
          parsed = JSON.parse(parsed);
        }
      } else {
        parsed = args.response;
      }
      const validated = CellTreeSchema.parse(parsed);

      // Additional validation: check for file conflicts
      const conflicts = detectFileConflicts(validated.subtasks);

      if (conflicts.length > 0) {
        return JSON.stringify(
          {
            valid: false,
            error: `File conflicts detected: ${conflicts.join(", ")}`,
            hint: "Each file can only be assigned to one subtask",
          },
          null,
          2,
        );
      }

      // Check dependency indices are valid
      for (let i = 0; i < validated.subtasks.length; i++) {
        const deps = validated.subtasks[i].dependencies;
        for (const dep of deps) {
          // Check bounds first
          if (dep < 0 || dep >= validated.subtasks.length) {
            return JSON.stringify(
              {
                valid: false,
                error: `Invalid dependency: subtask ${i} depends on ${dep}, but only ${validated.subtasks.length} subtasks exist (indices 0-${validated.subtasks.length - 1})`,
                hint: "Dependency index is out of bounds",
              },
              null,
              2,
            );
          }
          // Check forward references
          if (dep >= i) {
            return JSON.stringify(
              {
                valid: false,
                error: `Invalid dependency: subtask ${i} depends on ${dep}, but dependencies must be earlier in the array`,
                hint: "Reorder subtasks so dependencies come before dependents",
              },
              null,
              2,
            );
          }
        }
      }

      // Check for instruction conflicts between subtasks
      const instructionConflicts = detectInstructionConflicts(
        validated.subtasks,
      );

      // Capture decomposition for eval if all required params provided
      if (
        args.project_path &&
        args.task &&
        args.strategy &&
        args.epic_id
      ) {
        try {
          const { captureDecomposition } = await import("../eval-capture.js");
          captureDecomposition({
            epicId: args.epic_id,
            projectPath: args.project_path,
            task: args.task,
            context: args.context,
            strategy: args.strategy,
            epicTitle: validated.epic.title,
            epicDescription: validated.epic.description,
            subtasks: validated.subtasks.map((s) => ({
              title: s.title,
              description: s.description,
              files: s.files,
              dependencies: s.dependencies,
              estimated_complexity: s.estimated_complexity,
            })),
          });
        } catch (error) {
          // Non-fatal - don't block validation if capture fails
          console.warn("[swarm_validate_decomposition] Failed to capture decomposition:", error);
        }
      }

      return JSON.stringify(
        {
          valid: true,
          cell_tree: validated,
          stats: {
            subtask_count: validated.subtasks.length,
            total_files: new Set(validated.subtasks.flatMap((s) => s.files))
              .size,
            total_complexity: validated.subtasks.reduce(
              (sum, s) => sum + s.estimated_complexity,
              0,
            ),
          },
          // Include conflicts as warnings (not blocking)
          warnings:
            instructionConflicts.length > 0
              ? {
                  instruction_conflicts: instructionConflicts,
                  hint: "Review these potential conflicts between subtask instructions",
                }
              : undefined,
        },
        null,
        2,
      );
    } catch (error) {
      if (error instanceof z.ZodError) {
        return JSON.stringify(
          {
            valid: false,
            error: "Schema validation failed",
            details: error.issues,
          },
          null,
          2,
        );
      }
      if (error instanceof SyntaxError) {
        return JSON.stringify(
          {
            valid: false,
            error: "Invalid JSON",
            details: error.message,
          },
          null,
          2,
        );
      }
      throw error;
    }
  },
});

/**
 * Delegate task decomposition to a swarm/planner subagent
 *
 * Returns a prompt for spawning a planner agent that will handle all decomposition
 * reasoning. This keeps the coordinator context lean by offloading:
 * - Strategy selection
 * - CASS queries
 * - Skills discovery
 * - File analysis
 * - CellTree generation
 *
 * The planner returns ONLY structured CellTree JSON, which the coordinator
 * validates and uses to create cells.
 *
 * @example
 * ```typescript
 * // Coordinator workflow:
 * const delegateResult = await swarm_delegate_planning({
 *   task: "Add user authentication",
 *   context: "Next.js 14 app",
 * });
 *
 * // Parse the result
 * const { prompt, subagent_type } = JSON.parse(delegateResult);
 *
 * // Spawn subagent using Task tool
 * const plannerResponse = await Task(prompt, subagent_type);
 *
 * // Validate the response
 * await swarm_validate_decomposition({ response: plannerResponse });
 * ```
 */
export const swarm_delegate_planning = tool({
  description:
    "Delegate task decomposition to a swarm/planner subagent. Returns a prompt to spawn the planner. Use this to keep coordinator context lean - all planning reasoning happens in the subagent.",
  args: {
    task: tool.schema.string().min(1).describe("The task to decompose"),
    context: tool.schema
      .string()
      .optional()
      .describe("Additional context to include"),
    strategy: tool.schema
      .enum(["auto", "file-based", "feature-based", "risk-based"])
      .optional()
      .default("auto")
      .describe("Decomposition strategy (default: auto-detect)"),
    query_cass: tool.schema
      .boolean()
      .optional()
      .default(true)
      .describe("Query CASS for similar past tasks (default: true)"),
  },
  async execute(args, _ctx) {
    // Import needed modules
    const { selectStrategy, formatStrategyGuidelines } =
      await import("../swarm-strategies");
    const { formatMemoryQueryForDecomposition } = await import("../learning");
    const { listSkills, getSkillsContextForSwarm, findRelevantSkills } =
      await import("../skills");

    // Select strategy
    let selectedStrategy: Exclude<DecompositionStrategy, "auto">;
    let strategyReasoning: string;

    if (args.strategy && args.strategy !== "auto") {
      selectedStrategy = args.strategy;
      strategyReasoning = `User-specified strategy: ${selectedStrategy}`;
    } else {
      const selection = await selectStrategy(args.task);
      selectedStrategy = selection.strategy;
      strategyReasoning = selection.reasoning;
    }

    // Capture strategy selection decision (legacy eval capture)
    try {
      captureCoordinatorEvent({
        session_id: _ctx.sessionID || "unknown",
        epic_id: "planning", // No epic ID yet - this is pre-decomposition
        timestamp: new Date().toISOString(),
        event_type: "DECISION",
        decision_type: "strategy_selected",
        payload: {
          strategy: selectedStrategy,
          reasoning: strategyReasoning,
          task_preview: args.task.slice(0, 100),
        },
      });
    } catch (error) {
      // Non-fatal - don't block planning if capture fails
      console.warn("[swarm_delegate_planning] Failed to capture strategy_selected:", error);
    }

    // Query CASS for similar past tasks
    let cassContext = "";
    let cassResultInfo: {
      queried: boolean;
      results_found?: number;
      included_in_context?: boolean;
      reason?: string;
    };

    if (args.query_cass !== false) {
      const cassResult = await queryCassHistory(args.task, 3);
      if (cassResult.status === "success") {
        cassContext = formatCassHistoryForPrompt(cassResult.data);
        cassResultInfo = {
          queried: true,
          results_found: cassResult.data.results.length,
          included_in_context: true,
        };
      } else {
        cassResultInfo = {
          queried: true,
          results_found: 0,
          included_in_context: false,
          reason: cassResult.status,
        };
      }
    } else {
      cassResultInfo = { queried: false, reason: "disabled" };
    }

    // Capture decision trace (new context graph architecture)
    // Must be after CASS query so we have cassResultInfo
    try {
      await traceStrategySelection({
        projectKey: args.context?.includes("/") ? args.context.split(" ")[0] : process.cwd(),
        agentName: "coordinator",
        epicId: undefined, // No epic ID yet - this is pre-decomposition
        strategy: selectedStrategy,
        reasoning: strategyReasoning,
        confidence: undefined, // Could be added from selectStrategy result
        taskPreview: args.task.slice(0, 200),
        inputsGathered: cassResultInfo.queried
          ? [
              {
                source: "cass",
                query: args.task,
                results: cassResultInfo.results_found ?? 0,
              },
            ]
          : undefined,
        alternatives: undefined, // Could be added from selectStrategy result
      });
    } catch (error) {
      // Non-fatal - don't block planning if trace fails
      console.warn("[swarm_delegate_planning] Failed to trace strategy_selection:", error);
    }

    // Fetch skills context
    let skillsContext = "";
    let skillsInfo: { included: boolean; count?: number; relevant?: string[] } =
      {
        included: false,
      };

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

    // Format strategy guidelines
    const strategyGuidelines = formatStrategyGuidelines(selectedStrategy);

    // Combine user context
    const contextSection = args.context
      ? `## Additional Context\n${args.context}`
      : "## Additional Context\n(none provided)";

    // Build the planning prompt with clear instructions for JSON-only output
    const planningPrompt = STRATEGY_DECOMPOSITION_PROMPT.replace(
      "{task}",
      args.task,
    )
      .replace("{strategy_guidelines}", strategyGuidelines)
      .replace("{context_section}", contextSection)
      .replace("{cass_history}", cassContext || "")
      .replace("{skills_context}", skillsContext || "");

    // Add strict JSON-only instructions for the subagent
    const subagentInstructions = `
## CRITICAL: Output Format

You are a planner subagent. Your ONLY output must be valid JSON matching the CellTree schema.

DO NOT include:
- Explanatory text before or after the JSON
- Markdown code fences (\`\`\`json)
- Commentary or reasoning

OUTPUT ONLY the raw JSON object.

## Example Output

{
  "epic": {
    "title": "Add user authentication",
    "description": "Implement OAuth-based authentication system"
  },
  "subtasks": [
    {
      "title": "Set up OAuth provider",
      "description": "Configure OAuth client credentials and redirect URLs",
      "files": ["src/auth/oauth.ts", "src/config/auth.ts"],
      "dependencies": [],
      "estimated_complexity": 2
    },
    {
      "title": "Create auth routes",
      "description": "Implement login, logout, and callback routes",
      "files": ["src/app/api/auth/[...nextauth]/route.ts"],
      "dependencies": [0],
      "estimated_complexity": 3
    }
  ]
}

Now generate the CellTree for the given task.`;

    const fullPrompt = `${planningPrompt}\n\n${subagentInstructions}`;

    // Return structured output for coordinator
    return JSON.stringify(
      {
        prompt: fullPrompt,
        subagent_type: "swarm-planner",
        description: "Task decomposition planning",
        strategy: {
          selected: selectedStrategy,
          reasoning: strategyReasoning,
        },
        expected_output: "CellTree JSON (raw JSON, no markdown)",
        next_steps: [
          "1. Spawn subagent with Task tool using returned prompt",
          "2. Parse subagent response as JSON",
          "3. Validate with swarm_validate_decomposition",
          "4. Create cells with hive_create_epic",
        ],
        cass_history: cassResultInfo,
        skills: skillsInfo,
        // Add semantic-memory query instruction
        memory_query: formatMemoryQueryForDecomposition(args.task, 3),
      },
      null,
      2,
    );
  },
});
