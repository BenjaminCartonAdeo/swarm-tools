/**
 * Swarm Decompose — errors
 */
import { z } from "zod";
// ============================================================================
// Errors
// ============================================================================

export class SwarmError extends Error {
  constructor(
    message: string,
    public readonly operation: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "SwarmError";
  }
}

export class DecompositionError extends SwarmError {
  constructor(
    message: string,
    public readonly zodError?: z.ZodError,
  ) {
    super(message, "decompose", zodError?.issues);
  }
}
