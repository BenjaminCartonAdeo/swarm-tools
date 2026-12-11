/**
 * Compaction hook — logger
 *
 * Lazily created child logger for the compaction phases. Logs to
 * ~/.config/swarm-tools/logs/compaction.1log with one record per phase:
 * START, GATHER, DETECT, INJECT, COMPLETE.
 */
import { createChildLogger } from "../logger.js";

let _logger: any | undefined;

export function getCompactionLogger() {
  if (!_logger) {
    _logger = createChildLogger("compaction");
  }
  return _logger;
}

/** Logger shape handed to detection and injection (default or injected). */
export type CompactionLogger = ReturnType<typeof getCompactionLogger>;
