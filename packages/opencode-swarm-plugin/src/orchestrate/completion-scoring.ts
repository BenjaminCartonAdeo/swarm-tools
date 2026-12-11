/**
 * swarm_complete — outcome scoring
 *
 * Scores a successful completion with the learning system and stores implicit
 * feedback for pattern maturity tracking. Non-fatal: any failure logs and
 * returns the partial result (matching the inline implementation, which kept
 * fields assigned before a throw).
 */
export interface CompletionScoringResult {
  scored: boolean;
  feedbackType?: string;
  score?: number;
  reasoning?: string;
}

/**
 * Score a completion outcome and persist implicit feedback.
 *
 * @param params - completion signals used by the learning scorer
 * @returns the scoring state exposed in the completion response
 */
export async function scoreCompletionOutcome(params: {
  beadId: string;
  startTime?: number;
  errorCount?: number;
  retryCount?: number;
  filesTouched?: string[];
}): Promise<CompletionScoringResult> {
  const { beadId, startTime, errorCount, retryCount, filesTouched } = params;
  const result: CompletionScoringResult = { scored: false };

  try {
    const { scoreOutcome, OutcomeSignalsSchema } = await import("../learning");
    const { getStorage } = await import("../storage");
    const { updatePatternMaturity } = await import("../pattern-maturity");

    // Build outcome signals
    const durationMs = startTime ? Date.now() - startTime : 0;
    const signals = OutcomeSignalsSchema.parse({
      bead_id: beadId,
      duration_ms: durationMs,
      error_count: errorCount ?? 0,
      retry_count: retryCount ?? 0,
      success: true, // swarm_complete only runs on success
      files_touched: filesTouched || [],
      timestamp: new Date().toISOString(),
      strategy: undefined, // TODO: Extract strategy from decomposition event
    });

    // Score the outcome
    const outcome = scoreOutcome(signals);
    result.scored = true;
    result.feedbackType = outcome.type;
    result.score = outcome.score;
    result.reasoning = outcome.reasoning;

    // Store feedback event
    const storage = await getStorage();
    const { outcomeToFeedback, scoreImplicitFeedback } = await import(
      "../learning"
    );
    const scoredOutcome = scoreImplicitFeedback(signals);
    const feedbackEvent = outcomeToFeedback(scoredOutcome, "task_completion");
    await storage.storeFeedback(feedbackEvent);

    // Update pattern maturity (if strategy was used)
    if (signals.strategy) {
      const maturity = await storage.getMaturity(signals.strategy);
      if (maturity) {
        const allFeedback = await storage.getMaturityFeedback(signals.strategy);
        const updated = updatePatternMaturity(maturity, allFeedback);
        await storage.storeMaturity(updated);
      }
    }
  } catch (error) {
    // Non-fatal - don't block completion if scoring fails
    console.warn(
      `[swarm_complete] Failed to score outcome (non-fatal): ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return result;
}
