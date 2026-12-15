/**
 * Dependency-free tool schema source shared by every MCP server.
 *
 * Both `swarm-tools/bin/mcp-server.ts` and
 * `claude-code-swarm-plugin/bin/mcp-server.ts` read the tool surface from
 * here, so names, descriptions and JSON schemas are maintained exactly once.
 *
 * HARD CONSTRAINT: this module must not gain runtime imports of
 * `@libsql/client`, `effect`, or any tool handler. The claude-code server
 * bundles it into a process that runs without native database dependencies.
 * Only zod (a plain library dependency of both packages) and the pure schema
 * modules under `./tools/` may be imported.
 */
import { z } from "zod";
import { SWARM_TOOLS } from "./tools/index.js";
import type { SwarmToolDefinition } from "./tools/types.js";

export type { SwarmToolDefinition };

/**
 * The canonical MCP tool surface.
 *
 * `SWARM_TOOLS` is assembled from one module per tool family, each of which is
 * a pure list of `{ name, label, description, parameters }` literals.
 */
export const SWARM_TOOL_SCHEMAS: readonly SwarmToolDefinition[] = SWARM_TOOLS;

/**
 * Convert a JSON Schema object to a Zod raw shape for the MCP SDK.
 *
 * Handles the common types used in tool parameter schemas. Array parameters
 * accept both a real array and a JSON-encoded string, because the MCP protocol
 * flattens array schemas to string on some clients; the caller coerces
 * strings to arrays before invoking the CLI when it knows the field is a list.
 *
 * Unknown property types fall back to `z.unknown()` so new schema shapes never
 * make a tool unusable.
 */
export function jsonSchemaToZodShape(schema: Record<string, unknown>): Record<string, z.ZodTypeAny> {
  const props = schema.properties as
    | Record<string, { type?: string; enum?: string[]; items?: Record<string, unknown> }>
    | undefined;
  const required = (schema.required as string[]) || [];

  if (!props || Object.keys(props).length === 0) {
    // Empty schema - accept any properties
    return {};
  }

  const shape: Record<string, z.ZodTypeAny> = {};

  for (const [key, prop] of Object.entries(props)) {
    let fieldSchema: z.ZodTypeAny;

    switch (prop.type) {
      case "string":
        fieldSchema = prop.enum ? z.enum(prop.enum as [string, ...string[]]) : z.string();
        break;
      case "number":
        fieldSchema = z.number();
        break;
      case "boolean":
        fieldSchema = z.boolean();
        break;
      case "array":
        // MCP protocol flattens array schemas to string, so accept both.
        // Actual coercion from string→array happens in the server.
        fieldSchema = z.union([z.string(), z.array(z.unknown())]);
        break;
      case "object":
        fieldSchema = z.object(jsonSchemaToZodShape(prop as Record<string, unknown>)).passthrough();
        break;
      default:
        fieldSchema = z.unknown();
    }

    // Make optional if not in required array
    shape[key] = required.includes(key) ? fieldSchema : fieldSchema.optional();
  }

  return shape; // passthrough allows extra properties
}
