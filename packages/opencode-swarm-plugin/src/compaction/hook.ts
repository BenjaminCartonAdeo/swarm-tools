/**
 * Compaction hook — hook wiring
 *
 * Orchestrates the compaction phases and injects swarm context based on
 * detection confidence:
 * - HIGH/MEDIUM: Full swarm context (definitely/probably a swarm)
 * - LOW: Fallback detection prompt (let compactor check context)
 * - NONE: No injection (probably not a swarm)
 *
 * The phase work itself lives in `./detection`, `./confidence`, `./injection`,
 * `./scan` and `./context`; this module only sequences it and keeps the
 * dependency-injection surface for tests.
 */
import { checkSwarmHealth } from "swarm-mail";
import {
  CompactionPhase,
  createMetricsCollector,
  getMetricsSummary,
  recordPhaseComplete,
  recordPhaseStart,
} from "../compaction-observability.js";
import { getHiveAdapter, getHiveWorkingDirectory } from "../hive.js";
import {
  applySessionEvidence,
  captureDetectionComplete,
  collectCompactionSignals,
} from "./confidence.js";
import { detectSwarm } from "./detection.js";
import { injectSwarmContext } from "./injection.js";
import { getCompactionLogger } from "./logger.js";
import { scanSessionMessages, type OpencodeClient } from "./scan.js";

/**
 * Options for creating a compaction hook with dependency injection
 */
export interface CompactionHookOptions {
  /** Optional OpenCode SDK client for scanning session messages */
  client?: OpencodeClient;
  /** Custom getHiveAdapter function (for testing) */
  getHiveAdapter?: (projectKey: string) => Promise<{
    queryCells: (
      projectKey: string,
      filters: Record<string, unknown>,
    ) => Promise<
      Array<{
        id: string;
        title?: string;
        type: string;
        status: string;
        parent_id: string | null;
        updated_at: number;
      }>
    >;
  }>;
  /** Custom checkSwarmHealth function (for testing) */
  checkSwarmHealth?: (projectKey?: string) => Promise<{
    healthy: boolean;
    database: "connected" | "disconnected";
    stats?: {
      events: number;
      agents: number;
      messages: number;
      reservations: number;
    };
  }>;
  /** Custom getHiveWorkingDirectory function (for testing) */
  getHiveWorkingDirectory?: () => string;
  /** Custom logger instance (for testing) */
  logger?: {
    info: (data: unknown, message?: string) => void;
    debug: (data: unknown, message?: string) => void;
    warn: (data: unknown, message?: string) => void;
    error: (data: unknown, message?: string) => void;
  };
}

/**
 * Create the compaction hook for use in plugin registration
 *
 * Injects swarm context based on detection confidence:
 * - HIGH/MEDIUM: Full swarm context (definitely/probably a swarm)
 * - LOW: Fallback detection prompt (let compactor check context)
 * - NONE: No injection (probably not a swarm)
 *
 * Philosophy: Err on the side of continuation. A false positive costs
 * a bit of context space. A false negative loses the swarm.
 *
 * @param options - Configuration options including SDK client and dependency injection hooks
 *
 * @example
 * ```typescript
 * import { createCompactionHook } from "opencode-swarm-plugin";
 *
 * export const SwarmPlugin: Plugin = async (input) => ({
 *   tool: { ... },
 *   "experimental.session.compacting": createCompactionHook({ client: input.client }),
 * });
 * ```
 *
 * @example Testing with custom dependencies
 * ```typescript
 * const hook = createCompactionHook({
 *   getHiveAdapter: async () => mockAdapter,
 *   checkSwarmHealth: async () => mockHealth,
 * });
 * ```
 */
export function createCompactionHook(
  options?: OpencodeClient | CompactionHookOptions,
) {
  // Support legacy client-only signature: createCompactionHook(client)
  // Check if it's CompactionHookOptions by looking for DI fields (not just 'client')
  const isOptions =
    options &&
    typeof options === "object" &&
    ("getHiveAdapter" in options ||
      "checkSwarmHealth" in options ||
      "getHiveWorkingDirectory" in options ||
      "client" in options);

  const opts: CompactionHookOptions = isOptions
    ? (options as CompactionHookOptions)
    : { client: options as OpencodeClient | undefined };

  const {
    client,
    getHiveAdapter: customGetHiveAdapter,
    checkSwarmHealth: customCheckSwarmHealth,
    getHiveWorkingDirectory: customGetHiveWorkingDirectory,
    logger: customLogger,
  } = opts;

  return async (
    input: { sessionID: string },
    output: { context: string[] },
  ): Promise<void> => {
    const startTime = Date.now();

    // Use custom logger if provided, otherwise use default
    const log = customLogger || getCompactionLogger();

    // Create metrics collector
    const metrics = createMetricsCollector({
      session_id: input.sessionID,
      has_sdk_client: !!client,
    });

    log.info(
      {
        session_id: input.sessionID,
        trigger: "session_compaction",
        has_sdk_client: !!client,
      },
      "compaction started",
    );

    recordPhaseStart(metrics, CompactionPhase.START);

    try {
      recordPhaseComplete(metrics, CompactionPhase.START);

      // Scan session messages for precise swarm state (if client available)
      recordPhaseStart(metrics, CompactionPhase.GATHER_SWARM_MAIL);
      const scannedState = await scanSessionMessages(client, input.sessionID);
      recordPhaseComplete(metrics, CompactionPhase.GATHER_SWARM_MAIL);

      // Also run heuristic detection from hive/swarm-mail
      recordPhaseStart(metrics, CompactionPhase.DETECT);
      const detection = await detectSwarm(
        customGetHiveAdapter || getHiveAdapter,
        customCheckSwarmHealth || checkSwarmHealth,
        customGetHiveWorkingDirectory || getHiveWorkingDirectory,
        log,
      );

      // Boost confidence if we found swarm evidence in session messages
      const effectiveConfidence = applySessionEvidence(
        scannedState,
        detection,
        metrics,
      );

      const detected =
        detection.detected || scannedState.epicId !== undefined;

      recordPhaseComplete(metrics, CompactionPhase.DETECT, {
        confidence: effectiveConfidence,
        detected,
      });

      // Capture detection_complete event
      const epicId =
        scannedState.epicId || detection.state?.epicId || "unknown";
      await captureDetectionComplete({
        sessionID: input.sessionID,
        epicId,
        confidence: effectiveConfidence,
        detected,
        reasons: detection.reasons,
      });

      recordPhaseStart(metrics, CompactionPhase.INJECT);
      await injectSwarmContext({
        output,
        confidence: effectiveConfidence,
        reasons: detection.reasons,
        detection,
        scannedState,
        metrics,
        log,
        sessionID: input.sessionID,
        epicId,
      });

      recordPhaseStart(metrics, CompactionPhase.COMPLETE);
      const duration = Date.now() - startTime;
      const summary = getMetricsSummary(metrics);

      // Calculate compaction recommendation signals
      const compaction = collectCompactionSignals(detection);

      // Log recommendation if signals present
      if (compaction.recommended) {
        log.info(
          {
            compaction_recommended: true,
            reasons: compaction.signals,
            open_subtasks: compaction.counts.openSubtasks,
            active_reservations: compaction.counts.activeReservations,
            registered_agents: compaction.counts.registeredAgents,
          },
          "compaction recommended",
        );
      }

      log.info(
        {
          duration_ms: duration,
          success: true,
          detected,
          confidence: effectiveConfidence,
          context_injected: output.context.length > 0,
          // Add metrics summary
          metrics: {
            phases: Object.keys(summary.phases).map((phase) => ({
              name: phase,
              duration_ms: summary.phases[phase].duration_ms,
              success: summary.phases[phase].success,
            })),
            patterns_extracted: summary.patterns_extracted,
            patterns_skipped: summary.patterns_skipped,
            extraction_success_rate: summary.extraction_success_rate,
            compaction_signals: compaction.signals,
          },
        },
        "compaction complete",
      );

      recordPhaseComplete(metrics, CompactionPhase.COMPLETE);
    } catch (error) {
      const duration = Date.now() - startTime;

      recordPhaseComplete(metrics, CompactionPhase.COMPLETE, {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });

      log.error(
        {
          duration_ms: duration,
          success: false,
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        },
        "compaction failed",
      );
      // Don't throw - compaction hook failures shouldn't break the session
    }
  };
}
