/**
 * swarm_complete — pattern observation capture
 *
 * After a successful completion, extracts decomposition patterns from the
 * parent epic's description and records one success observation per pattern so
 * the anti-pattern system can auto-deprecate. Entirely best-effort: any failure
 * logs and returns the empty observation shape.
 */

/** One inverted (anti-)pattern discovered while recording a success. */
export interface PatternInversionObservation {
  original: string;
  inverted: string;
  reason: string;
}

/** Shape returned to `swarm_complete`'s response under `pattern_observations`. */
export interface PatternObservations {
  extracted_patterns: string[];
  recorded_count: number;
  inversions: PatternInversionObservation[];
}

/** Minimal epic access needed to read the description patterns come from. */
export interface EpicDescriptionLookup {
  (projectKey: string, cellId: string): Promise<{
    description?: string | null;
  } | null>;
}

/**
 * Record successful pattern observations for a completed subtask.
 *
 * @param projectKey - project owning the hive
 * @param beadId - completed bead (recorded on each observation)
 * @param parentId - epic the bead belongs to, when known from the cell
 * @param getCell - cell lookup used to read the epic description
 */
export async function recordCompletionPatterns(params: {
  projectKey: string;
  beadId: string;
  parentId?: string | null;
  getCell: EpicDescriptionLookup;
}): Promise<PatternObservations> {
  const { projectKey, beadId, parentId, getCell } = params;
  const patternObservations: PatternObservations = {
    extracted_patterns: [],
    recorded_count: 0,
    inversions: [],
  };

  try {
    const {
      extractPatternsFromDescription,
      recordPatternObservation,
      createPattern,
      InMemoryPatternStorage,
    } = await import("../anti-patterns");

    // Determine epic ID: use parent_id if available, otherwise fall back to
    // extracting from bead_id.
    const epicIdForPattern =
      parentId || (beadId.includes(".") ? beadId.split(".")[0] : beadId);

    // Get epic to extract patterns from description
    const epicCell = await getCell(projectKey, epicIdForPattern);
    if (epicCell?.description) {
      const patterns = extractPatternsFromDescription(epicCell.description);
      patternObservations.extracted_patterns = patterns;

      if (patterns.length > 0) {
        // Initialize storage (in-memory for now, can integrate with persistent storage later)
        const patternStorage = new InMemoryPatternStorage();

        // Record observation for each pattern (success=true since swarm_complete only runs on success)
        for (const patternContent of patterns) {
          // Find or create pattern
          const existingPatterns =
            await patternStorage.findByContent(patternContent);
          let pattern = existingPatterns[0];

          if (!pattern) {
            // Create new pattern
            pattern = createPattern(patternContent, [
              "decomposition",
              "auto-detected",
            ]);
            await patternStorage.store(pattern);
          }

          // Record successful observation
          const result = recordPatternObservation(
            pattern,
            true, // success=true (swarm_complete only runs on success)
            beadId,
          );

          // Update storage with new counts
          await patternStorage.store(result.pattern);
          patternObservations.recorded_count++;

          // If pattern was inverted, store the anti-pattern
          if (result.inversion) {
            await patternStorage.store(result.inversion.inverted);
            patternObservations.inversions.push({
              original: result.inversion.original.content,
              inverted: result.inversion.inverted.content,
              reason: result.inversion.reason,
            });
          }
        }
      }
    }
  } catch (error) {
    // Non-fatal - don't block completion if pattern observation fails
    console.warn(
      `[swarm_complete] Failed to record pattern observations (non-fatal): ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return patternObservations;
}
