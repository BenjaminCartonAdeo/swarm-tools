/**
 * Hook-order spike fixture: the "observer".
 *
 * Records, for every `execute.before`, the prompt it was handed and whether it
 * already carries the mutator's marker. The finding is data: it proves whether
 * the host shares one input object across plugins or gives each a private copy.
 * Appends JSON lines to `$SWARMX_PROBE_LOG`; `$SWARMX_PROBE_ORDER` names the run.
 */
import { appendFileSync } from "node:fs";

import { Plugin } from "@opencode/plugin";

export default Plugin.define({
  id: "order-observer",
  setup: async (ctx) => {
    const before = await ctx.tool.hook("execute.before", (event) => {
      const file = process.env.SWARMX_PROBE_LOG;
      if (!file) return;
      const input = event.input as Record<string, unknown> | null;
      const prompt =
        input !== null && typeof input === "object" && typeof input.prompt === "string"
          ? input.prompt
          : null;
      const record = {
        kind: "execute.before",
        order: process.env.SWARMX_PROBE_ORDER ?? null,
        tool: event.tool,
        prompt,
        mutated: prompt !== null && prompt.includes("<!-- mutated -->"),
        keys: input !== null && typeof input === "object" ? Object.keys(input).sort() : [],
        at: Date.now(),
      };
      appendFileSync(file, `${JSON.stringify(record)}\n`);
    });

    return async () => {
      await before.dispose();
    };
  },
});
