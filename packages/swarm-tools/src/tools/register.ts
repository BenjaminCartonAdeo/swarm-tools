/**
 * Register every canonical tool with the clawdbot plugin API.
 */
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { executeSwarmTool } from "../cli.js";
import { addHivemindFindHints, addHivemindStoreHints } from "../hivemind/hints.js";
import { SWARM_TOOLS } from "./index.js";

type HintApplier = (resultJson: string, params: Record<string, unknown>) => string;

/** Tools whose responses get HATEOAS-style follow-up hints. */
const HINT_APPLIERS: Record<string, HintApplier> = {
  hivemind_find: addHivemindFindHints,
  hivemind_store: addHivemindStoreHints,
};

export function registerSwarmTools(api: OpenClawPluginApi): number {
  for (const tool of SWARM_TOOLS) {
    api.registerTool({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      parameters: tool.parameters,
      execute: async (_toolCallId: string, params: Record<string, unknown>) => {
        const result = executeSwarmTool(tool.name, params);
        const applyHints = HINT_APPLIERS[tool.name];
        return {
          content: [{ type: "text", text: applyHints ? applyHints(result, params) : result }],
        };
      },
    });
  }

  return SWARM_TOOLS.length;
}
