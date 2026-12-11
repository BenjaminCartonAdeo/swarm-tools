/**
 * AGENTS.md section builders and updater.
 *
 * Extracted from bin/swarm.ts during the CLI monolith split.
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "fs";

// ============================================================================
// AGENTS.md Update Utilities
// ============================================================================

export function detectNewline(content: string): "\r\n" | "\n" {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

export function backupFileWithTimestamp(filePath: string): string | null {
  try {
    const dir = dirname(filePath);
    const base = basename(filePath);
    const timestamp = new Date()
      .toISOString()
      .replace(/[:.]/g, "")
      .replace(/Z$/, "Z");
    const backupPath = join(dir, `${base}.swarm-backup-${timestamp}`);
    copyFileSync(filePath, backupPath);
    return backupPath;
  } catch {
    return null;
  }
}

function buildAgentsSkillsSection(
  bundledSkillsCsv: string,
  newline: string,
): string {
  return [
    "## Skills - Knowledge Injection",
    "",
    "Skills are reusable knowledge packages. Load them on-demand for specialized tasks.",
    "",
    "### When to Use",
    "",
    "- Before unfamiliar work - check if a skill exists",
    "- When you need domain-specific patterns",
    "- For complex workflows that benefit from guidance",
    "",
    "### Usage",
    "",
    "```bash",
    "skills_list()                              # See available skills",
    'skills_use(name="swarm-coordination")      # Load a skill',
    'skills_use(name="cli-builder", context="building a new CLI") # With context',
    "```",
    "",
    `**Bundled Skills:** ${bundledSkillsCsv}`,
  ].join(newline);
}

/**
 * Build the unified Hivemind section (ADR-011).
 * Replaces separate CASS and Semantic Memory sections.
 */
function buildAgentsHivemindSection(newline: string): string {
  return [
    "## Hivemind - Unified Memory System",
    "",
    "The hive remembers everything. Learnings, sessions, patterns—all searchable.",
    "",
    "**Unified storage:** Manual learnings and AI agent session histories stored in the same database, searchable together. Powered by libSQL vectors + Ollama embeddings.",
    "",
    "**Indexed agents:** Claude Code, Codex, Cursor, Gemini, Aider, ChatGPT, Cline, OpenCode, Amp, Pi-Agent",
    "",
    "### When to Use",
    "",
    "- **BEFORE implementing** - check if you or any agent solved it before",
    "- **After solving hard problems** - store learnings for future sessions",
    "- **Debugging** - search past sessions for similar errors",
    "- **Architecture decisions** - record reasoning, alternatives, tradeoffs",
    "- **Project-specific patterns** - capture domain rules and gotchas",
    "",
    "### Tools",
    "",
    "| Tool | Purpose |",
    "|------|---------|",
    "| `hivemind_store` | Store a memory (learnings, decisions, patterns) |",
    "| `hivemind_find` | Search all memories (learnings + sessions, semantic + FTS fallback) |",
    "| `hivemind_get` | Get specific memory by ID |",
    "| `hivemind_remove` | Delete outdated/incorrect memory |",
    "| `hivemind_validate` | Confirm memory still accurate (resets 90-day decay timer) |",
    "| `hivemind_stats` | Memory statistics and health check |",
    "| `hivemind_index` | Index AI session directories |",
    "| `hivemind_sync` | Sync to .hive/memories.jsonl (git-backed, team-shared) |",
    "",
    "### Usage",
    "",
    "**Store a learning** (include WHY, not just WHAT):",
    "",
    "```typescript",
    "hivemind_store({",
    '  information: "OAuth refresh tokens need 5min buffer before expiry to avoid race conditions. Without buffer, token refresh can fail mid-request if expiry happens between check and use.",',
    '  tags: "auth,oauth,tokens,race-conditions"',
    "})",
    "```",
    "",
    "**Search all memories** (learnings + sessions):",
    "",
    "```typescript",
    "// Search everything",
    'hivemind_find({ query: "token refresh", limit: 5 })',
    "",
    "// Search only learnings (manual entries)",
    'hivemind_find({ query: "authentication", collection: "default" })',
    "",
    "// Search only Claude sessions",
    'hivemind_find({ query: "Next.js caching", collection: "claude" })',
    "",
    "// Search only Cursor sessions",
    'hivemind_find({ query: "API design", collection: "cursor" })',
    "```",
    "",
    "**Get specific memory**:",
    "",
    "```typescript",
    'hivemind_get({ id: "mem_xyz123" })',
    "```",
    "",
    "**Delete outdated memory**:",
    "",
    "```typescript",
    'hivemind_remove({ id: "mem_old456" })',
    "```",
    "",
    "**Validate memory is still accurate** (resets decay):",
    "",
    "```typescript",
    "// Confirmed this memory is still relevant",
    'hivemind_validate({ id: "mem_xyz123" })',
    "```",
    "",
    "**Index new sessions**:",
    "",
    "```typescript",
    "// Automatically indexes ~/.config/opencode/sessions, ~/.cursor-tutor, etc.",
    "hivemind_index()",
    "```",
    "",
    "**Sync to git**:",
    "",
    "```typescript",
    "// Writes learnings to .hive/memories.jsonl for git sync",
    "hivemind_sync()",
    "```",
    "",
    "**Check stats**:",
    "",
    "```typescript",
    "hivemind_stats()",
    "```",
    "",
    "### Usage Pattern",
    "",
    "```bash",
    "# 1. Before starting work - query for relevant learnings",
    'hivemind_find({ query: "<task keywords>", limit: 5 })',
    "",
    "# 2. Do the work...",
    "",
    "# 3. After solving hard problem - store learning",
    "hivemind_store({",
    '  information: "<what you learned, WHY it matters>",',
    '  tags: "<relevant,tags>"',
    "})",
    "",
    "# 4. Validate memories when you confirm they're still accurate",
    'hivemind_validate({ id: "<memory-id>" })',
    "```",
    "",
    "### Integration with Workflow",
    "",
    "**At task start** (query BEFORE implementing):",
    "",
    "```bash",
    "# Check if you or any agent solved similar problems",
    'hivemind_find({ query: "OAuth token refresh buffer", limit: 5 })',
    "```",
    "",
    "**During debugging** (search past sessions):",
    "",
    "```bash",
    "# Find similar errors from past sessions",
    'hivemind_find({ query: "cannot read property of undefined", collection: "claude" })',
    "```",
    "",
    "**After solving problems** (store learnings):",
    "",
    "```bash",
    '# Store root cause + solution, not just "fixed it"',
    "hivemind_store({",
    '  information: "Next.js searchParams causes dynamic rendering. Workaround: destructure in parent, pass as props to cached child.",',
    '  tags: "nextjs,cache-components,dynamic-rendering,searchparams"',
    "})",
    "```",
    "",
    "**Learning from other agents**:",
    "",
    "```bash",
    "# See how Cursor handled similar feature",
    'hivemind_find({ query: "implement authentication", collection: "cursor" })',
    "```",
    "",
    "**Pro tip:** Query Hivemind at the START of complex tasks. Past solutions (yours or other agents') save time and prevent reinventing wheels.",
  ].join(newline);
}

// Legacy functions kept for backwards compatibility during migration
function buildAgentsCassSection(newline: string): string {
  // Redirect to Hivemind section
  return buildAgentsHivemindSection(newline);
}

function buildAgentsSemanticMemorySection(newline: string): string {
  // Redirect to Hivemind section
  return buildAgentsHivemindSection(newline);
}

function buildAgentsSwarmCoordinatorSection(newline: string): string {
  return [
    "## Swarm Coordinator Checklist (MANDATORY)",
    "",
    "When coordinating a swarm, you MUST monitor workers and review their output.",
    "",
    "### Monitor Loop",
    "",
    "```",
    "┌─────────────────────────────────────────────────────────────┐",
    "│                 COORDINATOR MONITOR LOOP                    │",
    "├─────────────────────────────────────────────────────────────┤",
    "│                                                             │",
    "│  1. CHECK INBOX                                             │",
    "│     swarmmail_inbox()                                       │",
    "│     swarmmail_read_message(message_id=N)                    │",
    "│                                                             │",
    "│  2. CHECK STATUS                                            │",
    "│     swarm_status(epic_id, project_key)                      │",
    "│                                                             │",
    "│  3. REVIEW COMPLETED WORK                                   │",
    "│     swarm_review(project_key, epic_id, task_id, files)      │",
    "│     → Generates review prompt with epic context + diff      │",
    "│                                                             │",
    "│  4. SEND FEEDBACK                                           │",
    "│     swarm_review_feedback(                                  │",
    "│       project_key, task_id, worker_id,                      │",
    "│       status=\"approved|needs_changes\",                      │",
    "│       issues=\"[{file, line, issue, suggestion}]\"            │",
    "│     )                                                       │",
    "│                                                             │",
    "│  5. INTERVENE IF NEEDED                                     │",
    "│     - Blocked >5min → unblock or reassign                   │",
    "│     - File conflicts → mediate                              │",
    "│     - Scope creep → approve or reject                       │",
    "│     - 3 review failures → escalate to human                 │",
    "│                                                             │",
    "└─────────────────────────────────────────────────────────────┘",
    "```",
    "",
    "### Review Tools",
    "",
    "| Tool | Purpose |",
    "|------|---------|",
    "| `swarm_review` | Generate review prompt with epic context, dependencies, and git diff |",
    "| `swarm_review_feedback` | Send approval/rejection to worker (tracks 3-strike rule) |",
    "",
    "### Review Criteria",
    "",
    "- Does work fulfill subtask requirements?",
    "- Does it serve the overall epic goal?",
    "- Does it enable downstream tasks?",
    "- Type safety, no obvious bugs?",
    "",
    "### 3-Strike Rule",
    "",
    "After 3 review rejections, task is marked **blocked**. This signals an architectural problem, not \"try harder.\"",
    "",
    "**NEVER skip the review step.** Workers complete faster when they get feedback.",
  ].join(newline);
}

function updateAgentsToolPreferencesBlock(
  content: string,
  newline: string,
): { content: string; changed: boolean } {
  const lower = content.toLowerCase();
  const openTag = "<tool_preferences>";
  const closeTag = "</tool_preferences>";
  const openIdx = lower.indexOf(openTag);
  const closeIdx = lower.indexOf(closeTag);

  if (openIdx === -1 || closeIdx === -1 || closeIdx <= openIdx) {
    return { content, changed: false };
  }

  const blockStart = openIdx;
  const blockEnd = closeIdx + closeTag.length;
  const before = content.slice(0, blockStart);
  const block = content.slice(blockStart, blockEnd);
  const after = content.slice(blockEnd);

  const hasSkillsTools =
    /skills_list/i.test(block) &&
    /skills_use/i.test(block) &&
    /skills_read/i.test(block);
  const hasCassTools =
    /cass_search/i.test(block) &&
    /cass_view/i.test(block) &&
    /cass_expand/i.test(block);
  const hasSemanticTools =
    /semantic-memory_find/i.test(block) &&
    /semantic-memory_store/i.test(block);
  const hasSwarmReviewTools =
    /swarm_review\b/i.test(block) &&
    /swarm_review_feedback/i.test(block);

  const linesToAdd: string[] = [];
  if (!hasSkillsTools) {
    linesToAdd.push(
      "- **skills_list, skills_use, skills_read** - Knowledge injection (load reusable skills)",
    );
  }
  if (!hasCassTools) {
    linesToAdd.push(
      "- **cass_search, cass_view, cass_expand** - Search past agent sessions",
    );
  }
  if (!hasSemanticTools) {
    linesToAdd.push(
      "- **semantic-memory_find, semantic-memory_store, semantic-memory_validate** - Persistent learning across sessions",
    );
  }
  if (!hasSwarmReviewTools) {
    linesToAdd.push(
      "- **swarm_review, swarm_review_feedback** - Coordinator reviews worker output (3-strike rule)",
    );
  }

  if (linesToAdd.length === 0) {
    return { content, changed: false };
  }

  const headingRe = /^###\s+Other Custom Tools.*$/m;
  const headingMatch = headingRe.exec(block);

  let updatedBlock: string;
  const insertion = newline + newline + linesToAdd.join(newline) + newline;

  if (headingMatch) {
    const insertAt = headingMatch.index + headingMatch[0].length;
    updatedBlock = block.slice(0, insertAt) + insertion + block.slice(insertAt);
  } else {
    const closeInBlock = block.toLowerCase().lastIndexOf(closeTag);
    updatedBlock =
      block.slice(0, closeInBlock) + insertion + block.slice(closeInBlock);
  }

  return { content: before + updatedBlock + after, changed: true };
}

export function updateAgentsMdContent({
  content,
  bundledSkillsCsv,
}: {
  content: string;
  bundledSkillsCsv: string;
}): { updated: string; changed: boolean; changes: string[] } {
  const newline = detectNewline(content);
  const changes: string[] = [];
  let updated = content;

  // Update bundled skills line (common formats)
  const beforeBundled = updated;
  updated = updated.replace(
    /^\*\*Bundled Skills:\*\*.*$/gm,
    `**Bundled Skills:** ${bundledSkillsCsv}`,
  );
  updated = updated.replace(
    /^\*\*Bundled:\*\*.*$/gm,
    `**Bundled:** ${bundledSkillsCsv}`,
  );
  if (updated !== beforeBundled) {
    changes.push("Updated bundled skills list");
  }

  // ADR-011: Migrate old tool names to hivemind
  const hasOldCassTools = /cass_search\(|cass_view\(|cass_expand\(/i.test(updated);
  const hasOldSemanticTools = /semantic-memory_store\(|semantic-memory_find\(/i.test(updated);
  const hasHivemindTools = /hivemind_store\(|hivemind_find\(/i.test(updated);
  
  // If has old tools but not new hivemind tools, we need to update
  if ((hasOldCassTools || hasOldSemanticTools) && !hasHivemindTools) {
    // Replace old tool references with hivemind equivalents
    const beforeMigration = updated;
    
    // Tool name replacements
    updated = updated.replace(/semantic-memory_store\(/g, "hivemind_store(");
    updated = updated.replace(/semantic-memory_find\(/g, "hivemind_find(");
    updated = updated.replace(/semantic-memory_get\(/g, "hivemind_get(");
    updated = updated.replace(/semantic-memory_remove\(/g, "hivemind_remove(");
    updated = updated.replace(/semantic-memory_validate\(/g, "hivemind_validate(");
    updated = updated.replace(/semantic-memory_list\(/g, "hivemind_find(");
    updated = updated.replace(/semantic-memory_stats\(/g, "hivemind_stats(");
    updated = updated.replace(/cass_search\(/g, "hivemind_find(");
    updated = updated.replace(/cass_view\(/g, "hivemind_get(");
    updated = updated.replace(/cass_expand\(/g, "hivemind_get(");
    updated = updated.replace(/cass_health\(/g, "hivemind_stats(");
    updated = updated.replace(/cass_index\(/g, "hivemind_index(");
    updated = updated.replace(/cass_stats\(/g, "hivemind_stats(");
    
    // Table references (without parentheses)
    updated = updated.replace(/\| `semantic-memory_store` \|/g, "| `hivemind_store` |");
    updated = updated.replace(/\| `semantic-memory_find` \|/g, "| `hivemind_find` |");
    updated = updated.replace(/\| `semantic-memory_get` \|/g, "| `hivemind_get` |");
    updated = updated.replace(/\| `semantic-memory_remove` \|/g, "| `hivemind_remove` |");
    updated = updated.replace(/\| `semantic-memory_validate` \|/g, "| `hivemind_validate` |");
    updated = updated.replace(/\| `semantic-memory_list` \|/g, "| `hivemind_find` |");
    updated = updated.replace(/\| `semantic-memory_stats` \|/g, "| `hivemind_stats` |");
    updated = updated.replace(/\| `semantic-memory_migrate` \|/g, "| `hivemind_stats` |");
    updated = updated.replace(/\| `semantic-memory_check` \|/g, "| `hivemind_stats` |");
    updated = updated.replace(/\| `cass_search` \|/g, "| `hivemind_find` |");
    updated = updated.replace(/\| `cass_view` \|/g, "| `hivemind_get` |");
    updated = updated.replace(/\| `cass_expand` \|/g, "| `hivemind_get` |");
    updated = updated.replace(/\| `cass_health` \|/g, "| `hivemind_stats` |");
    updated = updated.replace(/\| `cass_index` \|/g, "| `hivemind_index` |");
    updated = updated.replace(/\| `cass_stats` \|/g, "| `hivemind_stats` |");
    
    if (updated !== beforeMigration) {
      changes.push("Migrated cass_*/semantic-memory_* to hivemind_* (ADR-011)");
    }
  }

  // Update tool preferences block if present
  const toolPrefsResult = updateAgentsToolPreferencesBlock(updated, newline);
  if (toolPrefsResult.changed) {
    updated = toolPrefsResult.content;
    changes.push("Updated tool_preferences tool list");
  }

  // Check for sections - now unified under Hivemind
  const hasSkillsSection =
    /^#{1,6}\s+Skills\b/im.test(updated) || /skills_list\(\)/.test(updated);
  const hasHivemindSection =
    /^#{1,6}\s+Hivemind\b/im.test(updated) || /hivemind_store\(/.test(updated);
  const hasSwarmCoordinatorSection =
    /^#{1,6}\s+Swarm Coordinator\b/im.test(updated) ||
    /swarm_review\(/.test(updated) ||
    /COORDINATOR MONITOR LOOP/i.test(updated);

  const sectionsToAppend: string[] = [];
  if (!hasSkillsSection) {
    sectionsToAppend.push(
      buildAgentsSkillsSection(bundledSkillsCsv, newline),
    );
    changes.push("Added Skills section");
  }
  if (!hasHivemindSection) {
    sectionsToAppend.push(buildAgentsHivemindSection(newline));
    changes.push("Added Hivemind section (unified memory)");
  }
  if (!hasSwarmCoordinatorSection) {
    sectionsToAppend.push(buildAgentsSwarmCoordinatorSection(newline));
    changes.push("Added Swarm Coordinator Checklist section");
  }

  if (sectionsToAppend.length > 0) {
    const trimmed = updated.replace(/\s+$/g, "");
    const needsRule = !/^\s*---\s*$/m.test(trimmed.slice(-3000));
    updated =
      trimmed +
      newline +
      newline +
      (needsRule ? `---${newline}${newline}` : "") +
      sectionsToAppend.join(newline + newline);
  }

  // Ensure trailing newline
  if (!updated.endsWith(newline)) {
    updated += newline;
  }

  return { updated, changed: updated !== content, changes };
}

export function updateAgentsMdFile({
  agentsPath,
  bundledSkillsCsv,
}: {
  agentsPath: string;
  bundledSkillsCsv: string;
}): { changed: boolean; backupPath?: string; changes: string[] } {
  const original = readFileSync(agentsPath, "utf-8");
  const { updated, changed, changes } = updateAgentsMdContent({
    content: original,
    bundledSkillsCsv,
  });

  if (!changed) {
    return { changed: false, changes: ["No changes needed"] };
  }

  const backupPath = backupFileWithTimestamp(agentsPath) || undefined;
  writeFileSync(agentsPath, updated, "utf-8");
  return { changed: true, backupPath, changes };
}
