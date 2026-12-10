/**
 * Compaction hook — context injection
 *
 * Chooses what to inject into the compaction context from the effective
 * confidence, records the INJECT phase, captures the generated prompt for eval
 * scoring, and logs the result:
 * - high/medium → full swarm context with the dynamic state section
 * - low → fallback detection prompt
 * - none → nothing
 */
import {
  recordPhaseComplete,
  type CompactionMetrics,
  CompactionPhase,
} from "../compaction-observability.js";
import { captureCompactionEvent } from "../eval-capture.js";
import type { EffectiveConfidence } from "./confidence.js";
import { buildDynamicSwarmState, buildDynamicSwarmStateFromScanned } from "./context.js";
import type { SwarmDetection } from "./detection.js";
import type { CompactionLogger } from "./logger.js";
import {
  SWARM_COMPACTION_CONTEXT,
  SWARM_DETECTION_FALLBACK,
} from "./prompts.js";
import type { ScannedSwarmState } from "./scan.js";

/** Everything injection needs for one compaction. */
export interface InjectionArgs {
  /** Hook output — new context lines are pushed onto `context`. */
  output: { context: string[] };
  confidence: EffectiveConfidence;
  reasons: string[];
  detection: SwarmDetection;
  scannedState: ScannedSwarmState;
  metrics: CompactionMetrics;
  log: CompactionLogger;
  sessionID: string;
  epicId: string;
}

/**
 * Build the dynamic swarm-state section, preferring scanned state (ground
 * truth) over hive-detected state.
 */
function buildDynamicState(
  scannedState: ScannedSwarmState,
  detection: SwarmDetection,
): string {
  if (scannedState.epicId || scannedState.subtasks.size > 0) {
    // Use scanned state (more precise)
    return (
      buildDynamicSwarmStateFromScanned(
        scannedState,
        detection.state || {
          projectPath: scannedState.projectPath || process.cwd(),
          subtasks: { closed: 0, in_progress: 0, open: 0, blocked: 0 },
        },
      ) + "\n\n"
    );
  }
  if (detection.state && detection.state.epicId) {
    // Fall back to hive-detected state
    return buildDynamicSwarmState(detection.state) + "\n\n";
  }
  return "";
}

/** Inject the full swarm context (definite or probable swarm). */
async function injectFullContext(args: InjectionArgs): Promise<void> {
  const { output, confidence, reasons, detection, scannedState, metrics, log } =
    args;

  const header = `[Swarm detected: ${reasons.join(", ")}]\n\n`;
  const dynamicState = buildDynamicState(scannedState, detection);
  const contextContent = header + dynamicState + SWARM_COMPACTION_CONTEXT;

  output.context.push(contextContent);

  recordPhaseComplete(metrics, CompactionPhase.INJECT, {
    context_length: contextContent.length,
    context_type: "full",
  });

  // Capture prompt_generated event with FULL prompt content (for eval scoring)
  await captureCompactionEvent({
    session_id: args.sessionID,
    epic_id: args.epicId,
    compaction_type: "prompt_generated",
    payload: {
      prompt_length: contextContent.length,
      full_prompt: contextContent, // FULL content, not truncated - used for quality scoring
      context_type: "full",
      confidence,
    },
  });

  log.info(
    {
      confidence,
      context_length: contextContent.length,
      context_type: "full",
      reasons,
      has_dynamic_state: !!dynamicState,
      epic_id: scannedState.epicId || detection.state?.epicId,
      scanned_subtasks: scannedState.subtasks.size,
      scanned_agent: scannedState.agentName,
    },
    "injected swarm context",
  );
}

/** Inject the fallback detection prompt (possible swarm). */
async function injectFallbackContext(args: InjectionArgs): Promise<void> {
  const { output, confidence, reasons, metrics, log } = args;

  const header = `[Possible swarm: ${reasons.join(", ")}]\n\n`;
  const contextContent = header + SWARM_DETECTION_FALLBACK;

  output.context.push(contextContent);

  recordPhaseComplete(metrics, CompactionPhase.INJECT, {
    context_length: contextContent.length,
    context_type: "fallback",
  });

  // Capture prompt_generated event for fallback prompt
  await captureCompactionEvent({
    session_id: args.sessionID,
    epic_id: args.epicId,
    compaction_type: "prompt_generated",
    payload: {
      prompt_length: contextContent.length,
      full_prompt: contextContent,
      context_type: "fallback",
      confidence,
    },
  });

  log.info(
    {
      confidence,
      context_length: contextContent.length,
      context_type: "fallback",
      reasons,
    },
    "injected swarm context",
  );
}

/**
 * Inject swarm context based on the effective confidence.
 *
 * Always closes the INJECT phase, including when nothing is injected.
 */
export async function injectSwarmContext(args: InjectionArgs): Promise<void> {
  if (args.confidence === "high" || args.confidence === "medium") {
    await injectFullContext(args);
    return;
  }

  if (args.confidence === "low") {
    await injectFallbackContext(args);
    return;
  }

  // confidence === "none" - no injection, probably not a swarm
  recordPhaseComplete(args.metrics, CompactionPhase.INJECT, {
    context_type: "none",
  });

  args.log.debug(
    {
      confidence: args.confidence,
      context_type: "none",
    },
    "no swarm detected, skipping injection",
  );
}
