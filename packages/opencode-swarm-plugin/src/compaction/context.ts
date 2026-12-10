/**
 * Compaction hook — context builders
 *
 * Renders the dynamic swarm-state section that leads the injected context.
 * `buildDynamicSwarmStateFromScanned` prefers ground truth from session
 * messages; `buildDynamicSwarmState` falls back to hive-detected counts.
 */
import type { ScannedSwarmState } from "./scan.js";
import type { SwarmState } from "./detection.js";


// ============================================================================
// Dynamic Context Building
// ============================================================================

/**
 * Build dynamic swarm state section from detected state
 * 
 * This injects SPECIFIC values instead of placeholders, making the context
 * immediately actionable on resume.
 */
export function buildDynamicSwarmState(state: SwarmState): string {
  const parts: string[] = [];
  
  // Lead with epic context
  if (state.epicId && state.epicTitle) {
    parts.push(`You are coordinating epic **${state.epicId}** - ${state.epicTitle}`);
  } else if (state.epicId) {
    parts.push(`You are coordinating epic **${state.epicId}**`);
  }
  
  parts.push(`Project: ${state.projectPath}\n`);
  
  // IMMEDIATE ACTIONS section (must come FIRST for postCompactionDiscipline scoring)
  if (state.epicId) {
    parts.push(`## 1️⃣ IMMEDIATE ACTIONS (Do These FIRST)\n`);
    parts.push(`1. \`swarm_status(epic_id="${state.epicId}", project_key="${state.projectPath}")\` - Get current swarm state`);
    parts.push(`2. \`swarmmail_inbox(limit=5)\` - Check for worker messages and blockers`);
    parts.push(`3. For completed work: Review with \`swarm_review\` → \`swarm_review_feedback\``);
    parts.push(`4. For open subtasks: Spawn workers with \`swarm_spawn_subtask\``);
    parts.push(`5. For blocked work: Investigate, unblock, or reassign\n`);
  }
  
  // Swarm state summary
  parts.push(`## 🐝 Current Swarm State\n`);
  
  if (state.epicId && state.epicTitle) {
    parts.push(`**Epic:** ${state.epicId} - ${state.epicTitle}`);
    
    const totalSubtasks = state.subtasks.closed + state.subtasks.in_progress + 
                          state.subtasks.open + state.subtasks.blocked;
    
    if (totalSubtasks > 0) {
      parts.push(`**Subtasks:**`);
      if (state.subtasks.closed > 0) parts.push(`  - ${state.subtasks.closed} closed`);
      if (state.subtasks.in_progress > 0) parts.push(`  - ${state.subtasks.in_progress} in_progress`);
      if (state.subtasks.open > 0) parts.push(`  - ${state.subtasks.open} open`);
      if (state.subtasks.blocked > 0) parts.push(`  - ${state.subtasks.blocked} blocked`);
    }
  }
  
  parts.push(`**Project:** ${state.projectPath}\n`);
  
  return parts.join("\n");
}


/**
 * Build dynamic swarm state from scanned messages (more precise than hive detection)
 */
export function buildDynamicSwarmStateFromScanned(
  scanned: ScannedSwarmState,
  detected: SwarmState,
): string {
  const parts: string[] = [];

  // Prefer scanned data over detected
  const epicId = scanned.epicId || detected.epicId;
  const epicTitle = scanned.epicTitle || detected.epicTitle;
  const projectPath = scanned.projectPath || detected.projectPath;

  // Lead with epic context
  if (epicId && epicTitle) {
    parts.push(`You are coordinating epic **${epicId}** - ${epicTitle}`);
  } else if (epicId) {
    parts.push(`You are coordinating epic **${epicId}**`);
  }

  if (scanned.agentName) {
    parts.push(`Coordinator: ${scanned.agentName}`);
  }

  parts.push(`Project: ${projectPath}\n`);

  // IMMEDIATE ACTIONS section (must come FIRST for postCompactionDiscipline scoring)
  if (epicId) {
    parts.push(`## 1️⃣ IMMEDIATE ACTIONS (Do These FIRST)\n`);
    parts.push(
      `1. \`swarm_status(epic_id="${epicId}", project_key="${projectPath}")\` - Get current swarm state`,
    );
    parts.push(`2. \`swarmmail_inbox(limit=5)\` - Check for worker messages and blockers`);
    parts.push(
      `3. For completed work: Review with \`swarm_review\` → \`swarm_review_feedback\``,
    );
    parts.push(`4. For open subtasks: Spawn workers with \`swarm_spawn_subtask\``);
    parts.push(`5. For blocked work: Investigate, unblock, or reassign\n`);
  }

  // Swarm state summary
  parts.push(`## 🐝 Current Swarm State\n`);

  if (epicId) {
    parts.push(`**Epic:** ${epicId}${epicTitle ? ` - ${epicTitle}` : ""}`);
  }

  // Show detailed subtask info from scanned state
  if (scanned.subtasks.size > 0) {
    parts.push(`\n**Subtasks:**`);
    for (const [id, subtask] of scanned.subtasks) {
      const status = subtask.status === "completed" ? "✓" : `[${subtask.status}]`;
      const worker = subtask.worker ? ` → ${subtask.worker}` : "";
      const files = subtask.files?.length ? ` (${subtask.files.join(", ")})` : "";
      parts.push(`  - ${id}: ${subtask.title} ${status}${worker}${files}`);
    }
  } else if (detected.subtasks) {
    // Fall back to counts from hive detection
    const total =
      detected.subtasks.closed +
      detected.subtasks.in_progress +
      detected.subtasks.open +
      detected.subtasks.blocked;

    if (total > 0) {
      parts.push(`\n**Subtasks:**`);
      if (detected.subtasks.closed > 0)
        parts.push(`  - ${detected.subtasks.closed} closed`);
      if (detected.subtasks.in_progress > 0)
        parts.push(`  - ${detected.subtasks.in_progress} in_progress`);
      if (detected.subtasks.open > 0)
        parts.push(`  - ${detected.subtasks.open} open`);
      if (detected.subtasks.blocked > 0)
        parts.push(`  - ${detected.subtasks.blocked} blocked`);
    }
  }

  parts.push(`\n**Project:** ${projectPath}`);

  // Show last action if available
  if (scanned.lastAction) {
    parts.push(`**Last Action:** \`${scanned.lastAction.tool}\``);
  }

  return parts.join("\n");
}
