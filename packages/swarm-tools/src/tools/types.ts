/**
 * Canonical tool definition shape shared by every family module.
 *
 * `parameters` stays a plain JSON-schema object because both the plugin API
 * and the MCP server translate it at registration time.
 */
export interface SwarmToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
}
