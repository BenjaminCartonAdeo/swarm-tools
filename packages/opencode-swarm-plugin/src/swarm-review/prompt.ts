/**
 * Swarm Review — prompt generation
 */
import type { ReviewPromptContext } from "./types.js";

/**
 * Generate a review prompt with full epic context
 *
 * The prompt includes:
 * - Epic goal (big picture)
 * - Task requirements
 * - Dependency context (what this builds on)
 * - Downstream context (what depends on this)
 * - The actual code diff
 * - Review criteria checklist
 */
export function generateReviewPrompt(context: ReviewPromptContext): string {
  const sections: string[] = [];

  // Header
  sections.push(`# Code Review: ${context.task_title}`);
  sections.push("");

  // Epic context (big picture)
  sections.push("## Epic Goal");
  sections.push(`**${context.epic_title}**`);
  if (context.epic_description) {
    sections.push(context.epic_description);
  }
  sections.push("");

  // Task requirements
  sections.push("## Task Requirements");
  sections.push(`**${context.task_title}**`);
  if (context.task_description) {
    sections.push(context.task_description);
  }
  sections.push("");

  // Dependency context
  if (
    context.completed_dependencies &&
    context.completed_dependencies.length > 0
  ) {
    sections.push("## This Task Builds On");
    for (const dep of context.completed_dependencies) {
      sections.push(`- **${dep.title}** (${dep.id})`);
      if (dep.summary) {
        sections.push(`  ${dep.summary}`);
      }
    }
    sections.push("");
  }

  // Downstream context
  if (context.downstream_tasks && context.downstream_tasks.length > 0) {
    sections.push("## Downstream Tasks (depend on this)");
    for (const task of context.downstream_tasks) {
      sections.push(`- **${task.title}** (${task.id})`);
    }
    sections.push("");
  }

  // Files touched
  sections.push("## Files Modified");
  for (const file of context.files_touched) {
    sections.push(`- \`${file}\``);
  }
  sections.push("");

  // Code diff
  sections.push("## Code Changes");
  sections.push("```diff");
  sections.push(context.diff);
  sections.push("```");
  sections.push("");

  // Review criteria
  sections.push("## Review Criteria");
  sections.push("");
  sections.push("Please evaluate the changes against these criteria:");
  sections.push("");
  sections.push(
    "1. **Fulfills Requirements**: Does the code implement what the task requires?"
  );
  sections.push(
    "2. **Serves Epic Goal**: Does this work contribute to the overall epic objective?"
  );
  sections.push(
    "3. **Enables Downstream**: Can downstream tasks use this work as expected?"
  );
  sections.push("4. **Type Safety**: Are types correct and complete?");
  sections.push("5. **No Critical Bugs**: Are there any obvious bugs or issues?");
  sections.push(
    "6. **Test Coverage**: Are there tests for the new code? (warning only)"
  );
  sections.push("");

  // Response format
  sections.push("## Response Format");
  sections.push("");
  sections.push("Respond with a JSON object:");
  sections.push("```json");
  sections.push(`{
  "status": "approved" | "needs_changes",
  "summary": "Brief summary of your review",
  "issues": [
    {
      "file": "path/to/file.ts",
      "line": 42,
      "issue": "Description of the problem",
      "suggestion": "How to fix it"
    }
  ]
}`);
  sections.push("```");

  return sections.join("\n");
}
