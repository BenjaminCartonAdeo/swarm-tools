/**
 * Compaction hook — confidence
 *
 * Turns heuristic detection plus session-message evidence into one effective
 * confidence level, records which patterns were extracted, and derives the
 * "should the session compact" signals from the detection reasons.
 *
 * Philosophy: err on the side of continuation. A false positive costs a bit of
 * context space; a false negative loses the swarm.
 */
import {
  recordPatternExtracted,
  type CompactionMetrics,
} from "../compaction-observability.js";
import { captureCompactionEvent } from "../eval-capture.js";
import type { SwarmDetection } from "./detection.js";
import type { ScannedSwarmState } from "./scan.js";

/** Effective confidence after session-message evidence is folded in. */
export type EffectiveConfidence = "high" | "medium" | "low" | "none";

/**
 * Boost the heuristic confidence with session-message evidence.
 *
 * Mutates `detection.reasons` with the evidence that raised the level, which
 * is the same reason list the injected header prints.
 */
export function applySessionEvidence(
  scannedState: ScannedSwarmState,
  detection: SwarmDetection,
  metrics: CompactionMetrics,
): EffectiveConfidence {
  let effectiveConfidence: EffectiveConfidence = detection.confidence;

  // TUNED: Boost from agent name (swarmmail_init) = medium confidence
  if (scannedState.agentName && effectiveConfidence === "none") {
    effectiveConfidence = "medium";
    detection.reasons.push("coordinator initialized (swarmmail_init)");
    recordPatternExtracted(
      metrics,
      "coordinator_init",
      "swarmmail_init detected",
    );
  }

  // TUNED: Boost from epic creation = medium confidence (before subtasks exist)
  if (scannedState.epicId && effectiveConfidence === "none") {
    effectiveConfidence = "medium";
    detection.reasons.push("epic created (hive_create_epic)");
    recordPatternExtracted(
      metrics,
      "epic_created",
      "hive_create_epic detected",
    );
  }

  if (scannedState.epicId || scannedState.subtasks.size > 0) {
    // Session messages show swarm activity - this is HIGH confidence
    if (effectiveConfidence === "none" || effectiveConfidence === "low") {
      effectiveConfidence = "medium";
      detection.reasons.push("swarm tool calls found in session");
      recordPatternExtracted(
        metrics,
        "swarm_tool_calls",
        "Found swarm tool calls in session",
      );
    }
    if (scannedState.subtasks.size > 0) {
      effectiveConfidence = "high";
      detection.reasons.push(
        `${scannedState.subtasks.size} subtasks spawned`,
      );
      recordPatternExtracted(
        metrics,
        "subtasks",
        `${scannedState.subtasks.size} subtasks spawned`,
      );
    }
  }

  return effectiveConfidence;
}

/**
 * Emit the `detection_complete` compaction event for eval scoring.
 */
export async function captureDetectionComplete(args: {
  sessionID: string;
  epicId: string;
  confidence: EffectiveConfidence;
  detected: boolean;
  reasons: string[];
}): Promise<void> {
  await captureCompactionEvent({
    session_id: args.sessionID,
    epic_id: args.epicId,
    compaction_type: "detection_complete",
    payload: {
      confidence: args.confidence,
      detected: args.detected,
      reasons: args.reasons,
      context_type:
        args.confidence === "high" || args.confidence === "medium"
          ? "full"
          : "fallback",
    },
  });
}

/** Counts behind the compaction recommendation. */
export interface CompactionSignalCounts {
  openSubtasks: number;
  activeReservations: number;
  registeredAgents: number;
}

/** Signals plus the recommendation they produce. */
export interface CompactionSignals {
  signals: string[];
  recommended: boolean;
  counts: CompactionSignalCounts;
}

/** Parse a count out of a detection reason like `3 active file reservations`. */
function countFromReason(reasons: string[], needle: string): number {
  const reason = reasons.find((r) => r.includes(needle));
  return reason ? parseInt(reason.match(/\d+/)?.[0] || "0") : 0;
}

/**
 * Calculate compaction recommendation signals.
 *
 * THRESHOLDS for "should compact":
 * - 3+ open subtasks = active coordination
 * - 2+ active reservations = workers editing
 * - 2+ registered agents = multi-agent session
 */
export function collectCompactionSignals(
  detection: SwarmDetection,
): CompactionSignals {
  const counts: CompactionSignalCounts = {
    openSubtasks: detection.state?.subtasks.open || 0,
    activeReservations: countFromReason(
      detection.reasons,
      "active file reservations",
    ),
    registeredAgents: countFromReason(detection.reasons, "registered agents"),
  };

  const signals: string[] = [];
  let recommended = false;

  if (counts.openSubtasks >= 3) {
    signals.push(`${counts.openSubtasks} open subtasks`);
    recommended = true;
  }
  if (counts.activeReservations >= 2) {
    signals.push(`${counts.activeReservations} active reservations`);
    recommended = true;
  }
  if (counts.registeredAgents >= 2) {
    signals.push(`${counts.registeredAgents} registered agents`);
    recommended = true;
  }

  return { signals, recommended, counts };
}
