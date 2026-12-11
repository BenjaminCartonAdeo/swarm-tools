/**
 * Swarm Decompose — shared validation (conflict detection)
 *
 * File conflicts and contradictory instruction detection. Pure functions,
 * used by the validation tool and the decomposition tools.
 */
import { POSITIVE_MARKERS, NEGATIVE_MARKERS } from "../swarm-strategies";
// ============================================================================
// Conflict Detection
// ============================================================================

/**
 * A detected conflict between subtask instructions
 */
export interface InstructionConflict {
  subtask_a: number;
  subtask_b: number;
  directive_a: string;
  directive_b: string;
  conflict_type: "positive_negative" | "contradictory";
  description: string;
}

/**
 * Extract directives from text based on marker words
 */
function extractDirectives(text: string): {
  positive: string[];
  negative: string[];
} {
  const sentences = text.split(/[.!?\n]+/).map((s) => s.trim().toLowerCase());
  const positive: string[] = [];
  const negative: string[] = [];

  for (const sentence of sentences) {
    if (!sentence) continue;

    const hasPositive = POSITIVE_MARKERS.some((m) => sentence.includes(m));
    const hasNegative = NEGATIVE_MARKERS.some((m) => sentence.includes(m));

    if (hasPositive && !hasNegative) {
      positive.push(sentence);
    } else if (hasNegative) {
      negative.push(sentence);
    }
  }

  return { positive, negative };
}

/**
 * Check if two directives conflict
 *
 * Simple heuristic: look for common subjects with opposite polarity
 */
function directivesConflict(positive: string, negative: string): boolean {
  // Extract key nouns/concepts (simple word overlap check)
  const positiveWords = new Set(
    positive.split(/\s+/).filter((w) => w.length > 3),
  );
  const negativeWords = negative.split(/\s+/).filter((w) => w.length > 3);

  // If they share significant words, they might conflict
  const overlap = negativeWords.filter((w) => positiveWords.has(w));
  return overlap.length >= 2;
}

/**
 * Detect conflicts between subtask instructions
 *
 * Looks for cases where one subtask says "always use X" and another says "avoid X".
 *
 * @param subtasks - Array of subtask descriptions
 * @returns Array of detected conflicts
 *
 * @see https://github.com/Dicklesworthstone/cass_memory_system/blob/main/src/curate.ts#L36-L89
 */
export function detectInstructionConflicts(
  subtasks: Array<{ title: string; description?: string }>,
): InstructionConflict[] {
  const conflicts: InstructionConflict[] = [];

  // Extract directives from each subtask
  const subtaskDirectives = subtasks.map((s, i) => ({
    index: i,
    title: s.title,
    ...extractDirectives(`${s.title} ${s.description || ""}`),
  }));

  // Compare each pair of subtasks
  for (let i = 0; i < subtaskDirectives.length; i++) {
    for (let j = i + 1; j < subtaskDirectives.length; j++) {
      const a = subtaskDirectives[i];
      const b = subtaskDirectives[j];

      // Check if A's positive conflicts with B's negative
      for (const posA of a.positive) {
        for (const negB of b.negative) {
          if (directivesConflict(posA, negB)) {
            conflicts.push({
              subtask_a: i,
              subtask_b: j,
              directive_a: posA,
              directive_b: negB,
              conflict_type: "positive_negative",
              description: `Subtask ${i} says "${posA}" but subtask ${j} says "${negB}"`,
            });
          }
        }
      }

      // Check if B's positive conflicts with A's negative
      for (const posB of b.positive) {
        for (const negA of a.negative) {
          if (directivesConflict(posB, negA)) {
            conflicts.push({
              subtask_a: j,
              subtask_b: i,
              directive_a: posB,
              directive_b: negA,
              conflict_type: "positive_negative",
              description: `Subtask ${j} says "${posB}" but subtask ${i} says "${negA}"`,
            });
          }
        }
      }
    }
  }

  return conflicts;
}

/**
 * Detect file conflicts in a bead tree
 *
 * @param subtasks - Array of subtasks with file assignments
 * @returns Array of files that appear in multiple subtasks
 */
export function detectFileConflicts(
  subtasks: Array<{ files: string[] }>,
): string[] {
  const allFiles = new Map<string, number>();
  const conflicts: string[] = [];

  for (const subtask of subtasks) {
    for (const file of subtask.files) {
      const count = allFiles.get(file) || 0;
      allFiles.set(file, count + 1);
      if (count === 1) {
        // Second occurrence - it's a conflict
        conflicts.push(file);
      }
    }
  }

  return conflicts;
}
