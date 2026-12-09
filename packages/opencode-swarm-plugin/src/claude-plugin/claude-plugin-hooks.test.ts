/**
 * Unit tests for Claude plugin hook wiring.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

type HookDefinition = {
  type: "command";
  command: string;
};

type HookGroup = {
  matcher: string;
  hooks: HookDefinition[];
};

type HooksConfig = {
  hooks: Record<string, HookGroup[]>;
};

// Resolve paths relative to this test file's location in the package
const PACKAGE_ROOT = resolve(__dirname, "..", "..");
const PLUGIN_ROOT = resolve(PACKAGE_ROOT, "claude-plugin");
const HOOKS_PATH = resolve(PLUGIN_ROOT, "hooks", "hooks.json");

// Simple hooks with empty matcher (run on all events)
const EXPECTED_SIMPLE_HOOKS: Record<string, string> = {
  SessionStart: "swarm claude session-start",
  UserPromptSubmit: "swarm claude user-prompt",
  PreCompact: "swarm claude pre-compact",
  SessionEnd: "swarm claude session-end",
};

// Tool-specific hooks with matchers. Each entry must exist in the config with the
// exact matcher + command pair. Matchers may be longer than the key (e.g. MCP
// aliases), so `matcher` here is matched with `includes`.
const EXPECTED_TOOL_HOOKS: Record<
  string,
  { matcher: string; command: string }[]
> = {
  PreToolUse: [
    { matcher: "Edit|Write", command: "swarm claude pre-edit" },
    { matcher: "swarm_complete", command: "swarm claude pre-complete" },
    { matcher: "TaskCreate|TaskUpdate", command: "swarm claude track-task" },
  ],
  PostToolUse: [
    { matcher: "hivemind_find", command: "swarm claude track-tool hivemind_find" },
    { matcher: "skills_use", command: "swarm claude track-tool skills_use" },
    { matcher: "swarmmail_init", command: "swarm claude track-tool swarmmail_init" },
    { matcher: "hivemind_store", command: "swarm claude track-tool hivemind_store" },
    { matcher: "swarm_complete", command: "swarm claude post-complete" },
    { matcher: "TaskUpdate", command: "swarm claude post-task-update" },
    { matcher: "skills_create", command: "swarm claude skill-reload" },
  ],
};

/**
 * Reads the Claude plugin hooks configuration from disk.
 */
function readHooksConfig(): HooksConfig {
  return JSON.parse(readFileSync(HOOKS_PATH, "utf-8")) as HooksConfig;
}

describe("claude-plugin hooks", () => {
  it("wires all expected simple hook commands", () => {
    const config = readHooksConfig();

    for (const [event, command] of Object.entries(EXPECTED_SIMPLE_HOOKS)) {
      const groups = config.hooks[event];
      expect(groups).toBeDefined();
      expect(groups.length).toBeGreaterThan(0);

      const [group] = groups;
      expect(group.matcher).toBe("");
      expect(group.hooks).toEqual([{ type: "command", command }]);
    }
  });

  it("wires tool-specific PreToolUse hooks", () => {
    const config = readHooksConfig();
    const groups = config.hooks["PreToolUse"];

    expect(groups).toBeDefined();

    for (const { matcher, command } of EXPECTED_TOOL_HOOKS.PreToolUse) {
      const hook = groups.find(g => g.matcher.includes(matcher));
      expect(hook).toBeDefined();
      expect(hook!.hooks).toEqual([{ type: "command", command }]);
    }
  });

  it("wires tool-specific PostToolUse hooks for tracking and completion", () => {
    const config = readHooksConfig();
    const groups = config.hooks["PostToolUse"];

    expect(groups).toBeDefined();

    for (const { matcher, command } of EXPECTED_TOOL_HOOKS.PostToolUse) {
      const hook = groups.find(g => g.matcher.includes(matcher));
      expect(hook).toBeDefined();
      expect(hook!.hooks).toEqual([{ type: "command", command }]);
    }
  });
});
