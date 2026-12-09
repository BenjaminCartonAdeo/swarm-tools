/**
 * Hook-order spike fixture: the "mutator".
 *
 * Mirrors what swarmx's dispatch gate does in `tool.execute.before`
 * (`attachDispatchToken`): append a marker to `event.input.prompt` in place.
 * The question the spike answers is whether a plugin loaded AFTER this one sees
 * that mutation. This fixture deliberately does nothing else.
 */
import { Plugin } from "@opencode/plugin";

export const MUTATION_MARKER = "<!-- mutated -->";

export default Plugin.define({
  id: "order-mutator",
  setup: async (ctx) => {
    const before = await ctx.tool.hook("execute.before", (event) => {
      const input = event.input as Record<string, unknown> | null;
      if (input === null || typeof input !== "object") return;
      if (typeof input.prompt !== "string") return;
      if (input.prompt.includes(MUTATION_MARKER)) return;
      input.prompt = `${input.prompt}\n\n${MUTATION_MARKER}`;
    });

    return async () => {
      await before.dispose();
    };
  },
});
