#!/usr/bin/env bun
/**
 * Thin MCP server for Claude Code that shells out to swarm CLI.
 *
 * This avoids bundling issues with native deps (@libsql/client) by
 * delegating all tool execution to the installed swarm CLI.
 *
 * Tool names, descriptions and JSON schemas come from the dependency-free
 * schema module in the swarm-tools package, so the shared surface is
 * maintained exactly once.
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
 * The registered tool surface: the shared schemas minus claude-excluded tools.
 */
const TOOL_DEFINITIONS: ToolInfo[] = [
  ...SWARM_TOOL_SCHEMAS.filter((tool) => !EXCLUDED_TOOL_NAMES.has(tool.name)).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: toInputSchema(tool),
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
 * Check that the swarm CLI is available and return its version.
 * Exits the process when the CLI is missing; falls back to "unknown" for
 * transient failures so the server can still start.
 */
function checkSwarmCli(): string {
  try {
    const output = execFileSync("swarm", ["--version"], {
      encoding: "utf-8",
      timeout: 5000,
    });
    // Parse version from output like "v0.57.5" or "0.57.5"
    const match = output.match(/v?(\d+\.\d+\.\d+)/);
    return match ? match[1] : "unknown";
  } catch (error) {
    const err = error as { code?: string };
    if (err.code === "ENOENT") {
      console.error("[swarm-mcp] ERROR: swarm CLI not found in PATH");
      console.error("[swarm-mcp] Install with: npm install -g @opencode/swarm");
      process.exit(1);
    }
    console.error("[swarm-mcp] WARNING: Failed to check swarm CLI version:", error);
    // Continue anyway - might be a transient error
    return "unknown";
  }
}

async function main(): Promise<void> {
  // Health check: verify swarm CLI is available before starting server
  const version = checkSwarmCli();

  const server = new McpServer({
    name: "swarm-tools",
    version,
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
