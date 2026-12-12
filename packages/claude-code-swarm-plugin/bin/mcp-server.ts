#!/usr/bin/env bun
/**
 * Thin MCP server for Claude Code that shells out to swarm CLI.
 *
 * This avoids bundling issues with native deps (@libsql/client) by
 * delegating all tool execution to the installed swarm CLI.
 *
 * Tool names, descriptions and JSON schemas come from the dependency-free
 * schema module in the swarm-tools package, so the shared surface is
 * maintained exactly once. Only claude-code-specific tools (`ralph_*`) live here.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { execFileSync } from "child_process";
import { randomBytes } from "crypto";
import {
  SWARM_TOOL_SCHEMAS,
  jsonSchemaToZodShape,
  type SwarmToolDefinition,
} from "../../swarm-tools/src/tool-schemas.js";

// Generate a persistent session ID for this MCP server instance
// This ensures all tool calls within the same MCP connection share state
const MCP_SESSION_ID = `mcp-${randomBytes(8).toString("hex")}`;

interface ToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface JsonSchemaObject {
  type?: string;
  properties?: Record<string, Record<string, unknown>>;
  required?: string[];
  [key: string]: unknown;
}

// ========== RALPH SUPERVISOR ==========
// Claude supervises, Codex executes. Claude-code-only, so not in the shared surface.
const RALPH_TOOLS: SwarmToolDefinition[] = [
  {
    name: "ralph_init",
    label: "Ralph Init",
    description: "Initialize a ralph supervisor project. Creates prd.json and progress.txt for tracking stories.",
    parameters: {
      type: "object",
      properties: {
        workdir: { type: "string", description: "Working directory (defaults to project root)" },
        project_name: { type: "string", description: "Project name (required)" },
        description: { type: "string", description: "Project description" },
        use_hive: { type: "boolean", description: "Track stories as hive cells (default: true)" },
      },
      required: ["project_name"],
    },
  },
  {
    name: "ralph_story",
    label: "Ralph Story",
    description: "Add a story (task) to the ralph project. Stories are discrete units of work that Codex will implement.",
    parameters: {
      type: "object",
      properties: {
        workdir: { type: "string", description: "Working directory" },
        title: { type: "string", description: "Story title (required)" },
        description: { type: "string", description: "Detailed description of what to implement (required)" },
        priority: { type: "number", description: "Priority 1-10 (1=highest, default 5)" },
        validation_command: { type: "string", description: "Command to validate (defaults to npm test)" },
        acceptance_criteria: { type: "array", items: { type: "string" }, description: "List of acceptance criteria (e.g., [\"Tests pass\", \"Types correct\"])" },
      },
      required: ["title", "description"],
    },
  },
  {
    name: "ralph_iterate",
    label: "Ralph Iterate",
    description: "Run a single ralph iteration. Picks the next pending story, spawns Codex to implement it, runs validation, and commits on success.",
    parameters: {
      type: "object",
      properties: {
        workdir: { type: "string", description: "Working directory" },
        model: { type: "string", description: "Codex model to use (default: gpt-5.3-codex)" },
        sandbox: { type: "string", description: "Sandbox mode: read-only, workspace-write, danger-full-access" },
        dry_run: { type: "boolean", description: "Don't actually run Codex, just show what would happen" },
        timeout_ms: { type: "number", description: "Timeout per iteration in ms (default: 600000)" },
      },
    },
  },
  {
    name: "ralph_loop",
    label: "Ralph Loop",
    description: "Run the ralph loop until all stories pass or limits are reached. Spawns Codex for each story, validates, commits on success, and continues.",
    parameters: {
      type: "object",
      properties: {
        workdir: { type: "string", description: "Working directory" },
        max_iterations: { type: "number", description: "Maximum iterations (default: 20)" },
        model: { type: "string", description: "Codex model (default: gpt-5.3-codex)" },
        sandbox: { type: "string", description: "Sandbox mode" },
        stop_on_failure: { type: "boolean", description: "Stop on first validation failure" },
        auto_commit: { type: "boolean", description: "Auto-commit on success (default: true)" },
        sync: { type: "boolean", description: "Run synchronously (default: false)" },
      },
    },
  },
  {
    name: "ralph_status",
    label: "Ralph Status",
    description: "Get the status of a ralph project or running loop job.",
    parameters: {
      type: "object",
      properties: {
        workdir: { type: "string", description: "Working directory" },
        job_id: { type: "string", description: "Specific job ID to check" },
      },
    },
  },
  {
    name: "ralph_cancel",
    label: "Ralph Cancel",
    description: "Cancel a running ralph loop.",
    parameters: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID to cancel (required)" },
      },
      required: ["job_id"],
    },
  },
  {
    name: "ralph_review",
    label: "Ralph Review",
    description: "Review a completed story. Approve to keep it passed, or reject with feedback to retry.",
    parameters: {
      type: "object",
      properties: {
        workdir: { type: "string", description: "Working directory" },
        story_id: { type: "string", description: "Story ID to review (required)" },
        approve: { type: "boolean", description: "Whether to approve the work (required)" },
        feedback: { type: "string", description: "Feedback if rejecting" },
      },
      required: ["story_id", "approve"],
    },
  },
];

/** Shared tools this server does not expose (queue tools are opencode-only). */
const EXCLUDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "queue_submit",
  "queue_status",
  "queue_list",
  "queue_cancel",
]);

/**
 * Shared schemas declare JSON arrays as JSON-encoded strings, because the
 * openclaw plugin transport accepts strings. The MCP SDK surfaces arrays
 * natively, so these parameters are re-declared as `type: "array"` here.
 * This is a transport-shape adapter, not a second schema source.
 */
const JSON_ARRAY_PARAMS: Readonly<Record<string, Readonly<Record<string, "string" | "object">>>> = {
  hive_create_epic: { subtasks: "object" },
  swarm_spawn_subtask: { files: "string" },
  swarm_progress: { files_touched: "string" },
  swarm_complete: { files_touched: "string" },
  swarm_review: { files_touched: "string" },
  swarmmail_send: { to: "string" },
  swarmmail_reserve: { paths: "string" },
  swarmmail_release: { paths: "string", reservation_ids: "string" },
};

function toInputSchema(tool: SwarmToolDefinition): Record<string, unknown> {
  const arrayParams = JSON_ARRAY_PARAMS[tool.name];
  const schema = tool.parameters as JsonSchemaObject;
  if (!arrayParams || !schema.properties) return tool.parameters;

  const properties: Record<string, Record<string, unknown>> = { ...schema.properties };
  for (const [key, itemType] of Object.entries(arrayParams)) {
    const prop = properties[key];
    if (!prop) continue;
    properties[key] = { ...prop, type: "array", items: { type: itemType } };
  }
  return { ...schema, properties };
}

/**
 * The registered tool surface: the shared schemas minus claude-excluded tools,
 * plus claude-only tools.
 */
const TOOL_DEFINITIONS: ToolInfo[] = [
  ...SWARM_TOOL_SCHEMAS.filter((tool) => !EXCLUDED_TOOL_NAMES.has(tool.name)).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: toInputSchema(tool),
  })),
  ...RALPH_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
  })),
];

/**
 * Build a lookup of which tool params are arrays, so we can coerce
 * string→array when the MCP protocol flattens array schemas to string.
 */
const ARRAY_PARAMS: Record<string, Set<string>> = {};
for (const tool of TOOL_DEFINITIONS) {
  const props = tool.inputSchema.properties as Record<string, { type?: string }> | undefined;
  if (!props) continue;
  for (const [key, prop] of Object.entries(props)) {
    if (prop.type === "array") {
      if (!ARRAY_PARAMS[tool.name]) ARRAY_PARAMS[tool.name] = new Set();
      ARRAY_PARAMS[tool.name].add(key);
    }
  }
}

/**
 * Coerce string values to arrays for params declared as type: "array".
 * The MCP protocol flattens all array schemas to type: "string", so Claude
 * sends JSON-encoded strings or pipe-delimited strings instead of arrays.
 */
function coerceArrayParams(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const arrayKeys = ARRAY_PARAMS[name];
  if (!arrayKeys) return args;

  const coerced = { ...args };
  for (const key of arrayKeys) {
    const val = coerced[key];
    if (typeof val !== "string") continue;

    const trimmed = val.trim();

    // Try JSON parse first (handles "[{...}, {...}]" and "[\"a\", \"b\"]")
    if (trimmed.startsWith("[")) {
      try {
        coerced[key] = JSON.parse(trimmed);
        continue;
      } catch {
        // Fall through to pipe-delimited
      }
    }

    // Pipe-delimited fallback (handles "task A | task B | task C")
    if (trimmed.includes("|")) {
      coerced[key] = trimmed.split("|").map(s => {
        const t = s.trim();
        // If the array items are objects (like subtasks), wrap in {title: ...}
        return t.startsWith("{") ? JSON.parse(t) : { title: t };
      });
      continue;
    }

    // Comma-separated fallback for simple string arrays
    if (trimmed.includes(",")) {
      coerced[key] = trimmed.split(",").map(s => s.trim()).filter(Boolean);
      continue;
    }

    // Single value → wrap in array
    coerced[key] = [trimmed.startsWith("{") ? JSON.parse(trimmed) : trimmed];
  }

  return coerced;
}

/**
 * Execute a tool via swarm CLI.
 * Uses execFileSync to eliminate shell injection risk.
 */
function executeTool(name: string, args: Record<string, unknown>): string {
  try {
    const coercedArgs = coerceArrayParams(name, args);
    const argsJson = JSON.stringify(coercedArgs);
    const output = execFileSync("swarm", ["tool", name, "--json", argsJson], {
      encoding: "utf-8",
      timeout: 300000, // 5 minute timeout for long operations
      env: {
        ...process.env,
        // Pass persistent session ID so swarmmail state persists across tool calls
        OPENCODE_SESSION_ID: MCP_SESSION_ID,
        CLAUDE_SESSION_ID: process.env.CLAUDE_SESSION_ID,
        CLAUDE_MESSAGE_ID: process.env.CLAUDE_MESSAGE_ID,
        CLAUDE_AGENT_NAME: process.env.CLAUDE_AGENT_NAME,
      },
    });
    return output;
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string; code?: string };
    if (err.stdout) return err.stdout;

    // Determine error code
    let errorCode = "EXECUTION_ERROR";
    if (err.code === "ENOENT") {
      errorCode = "CLI_NOT_FOUND";
    } else if (err.message?.includes("timeout")) {
      errorCode = "CLI_TIMEOUT";
    } else if (err.stderr?.includes("Unknown tool") || err.stderr?.includes("not found")) {
      errorCode = "TOOL_ERROR";
    }

    return JSON.stringify({
      success: false,
      error: {
        code: errorCode,
        message: err.message || String(error),
        stderr: err.stderr,
        hint: errorCode === "CLI_NOT_FOUND"
          ? "swarm CLI not found in PATH. Run: npm install -g @opencode/swarm"
          : errorCode === "CLI_TIMEOUT"
          ? "Tool execution timed out after 5 minutes"
          : undefined,
      },
    });
  }
}

/**
 * Get swarm CLI version.
 * Falls back to a placeholder if CLI not available.
 */
function getSwarmVersion(): string {
  try {
    const output = execFileSync("swarm", ["--version"], {
      encoding: "utf-8",
      timeout: 5000,
    });
    // Parse version from output like "v0.57.5" or "0.57.5"
    const match = output.match(/v?(\d+\.\d+\.\d+)/);
    return match ? match[1] : "unknown";
  } catch {
    return "unknown";
  }
}

async function main(): Promise<void> {
  // Health check: verify swarm CLI is available before starting server
  try {
    execFileSync("swarm", ["--version"], {
      encoding: "utf-8",
      timeout: 5000,
    });
  } catch (error) {
    const err = error as { code?: string };
    if (err.code === "ENOENT") {
      console.error("[swarm-mcp] ERROR: swarm CLI not found in PATH");
      console.error("[swarm-mcp] Install with: npm install -g @opencode/swarm");
      process.exit(1);
    } else {
      console.error("[swarm-mcp] WARNING: Failed to check swarm CLI version:", error);
      // Continue anyway - might be a transient error
    }
  }

  const server = new McpServer({
    name: "swarm-tools",
    version: getSwarmVersion(),
  });

  // Register tools with the shared schemas plus claude-only tools
  console.error(`[swarm-mcp] Registering ${TOOL_DEFINITIONS.length} tools`);

  for (const tool of TOOL_DEFINITIONS) {
    const zodSchema = jsonSchemaToZodShape(tool.inputSchema);

    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: zodSchema as any },
      async (args: Record<string, unknown>) => {
        const result = executeTool(tool.name, args ?? {});
        return {
          content: [{ type: "text" as const, text: result }],
        };
      }
    );
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[swarm-mcp] Server started");
}

main().catch((error) => {
  console.error("[swarm-mcp] Server failed", error);
  process.exit(1);
});
