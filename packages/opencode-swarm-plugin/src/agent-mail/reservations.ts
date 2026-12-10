/**
 * Agent Mail tools — file reservations
 */
import { tool } from "@opencode-ai/plugin";
import {
  AgentMailError,
  FileReservationConflictError,
} from "./errors.js";
import { requireState, setState } from "./session.js";
import {
  checkRateLimit,
  mcpCall,
  recordRateLimitedRequest,
} from "./client.js";
import type { ReservationResult } from "./types.js";

/**
 * Reserve file paths for exclusive editing
 */
export const agentmail_reserve = tool({
  description: "Reserve file paths for exclusive editing",
  args: {
    paths: tool.schema
      .array(tool.schema.string())
      .describe("File paths or globs to reserve (e.g., src/auth/**)"),
    ttl_seconds: tool.schema
      .number()
      .int()
      .positive()
      .describe("Time to live in seconds (required)"),
    exclusive: tool.schema
      .boolean()
      .optional()
      .describe("Exclusive lock (default: true)"),
    reason: tool.schema
      .string()
      .optional()
      .describe("Reason for reservation (include bead ID)"),
  },
  async execute(args, ctx) {
    const state = requireState(ctx.sessionID);

    // Check rate limit
    await checkRateLimit(state.agentName, "reserve");

    if (!args.ttl_seconds || args.ttl_seconds <= 0) {
      throw new AgentMailError(
        "ttl_seconds is required for file reservations",
        "file_reservation_paths",
      );
    }

    const result = await mcpCall<ReservationResult>("file_reservation_paths", {
      project_key: state.projectKey,
      agent_name: state.agentName,
      paths: args.paths,
      ttl_seconds: args.ttl_seconds,
      exclusive: args.exclusive ?? true,
      reason: args.reason || "",
    });

    // Handle unexpected response structure
    if (!result) {
      throw new AgentMailError(
        "Unexpected response: file_reservation_paths returned null/undefined",
        "file_reservation_paths",
      );
    }

    // Check for conflicts
    if (result.conflicts && result.conflicts.length > 0) {
      const conflictDetails = result.conflicts
        .map((c) => `${c.path}: held by ${c.holders.join(", ")}`)
        .join("\n");

      throw new FileReservationConflictError(
        `Cannot reserve files:\n${conflictDetails}`,
        result.conflicts,
      );
    }

    // Handle case where granted is undefined/null (alternative response formats)
    const granted = result.granted ?? [];
    if (!Array.isArray(granted)) {
      throw new AgentMailError(
        `Unexpected response format: expected granted to be an array, got ${typeof granted}`,
        "file_reservation_paths",
      );
    }

    // Store reservation IDs for auto-release
    const reservationIds = granted.map((r) => r.id);
    state.reservations = [...state.reservations, ...reservationIds];
    setState(ctx.sessionID, state);

    // Record successful request
    await recordRateLimitedRequest(state.agentName, "reserve");

    if (granted.length === 0) {
      return "No paths were reserved (empty granted list)";
    }

    return `Reserved ${granted.length} path(s):\n${granted
      .map((r) => `  - ${r.path_pattern} (expires: ${r.expires_ts})`)
      .join("\n")}`;
  },
});

/**
 * Release file reservations
 */
export const agentmail_release = tool({
  description: "Release file reservations (auto-called on task completion)",
  args: {
    paths: tool.schema
      .array(tool.schema.string())
      .optional()
      .describe("Specific paths to release (omit for all)"),
    reservation_ids: tool.schema
      .array(tool.schema.number())
      .optional()
      .describe("Specific reservation IDs to release"),
  },
  async execute(args, ctx) {
    const state = requireState(ctx.sessionID);

    // Check rate limit
    await checkRateLimit(state.agentName, "release");

    const shouldUseStoredIds =
      !args.paths && (!args.reservation_ids || args.reservation_ids.length === 0);
    const reservationIds =
      shouldUseStoredIds && state.reservations.length > 0
        ? state.reservations
        : args.reservation_ids;

    const result = await mcpCall<{ released: number; released_at: string }>(
      "release_file_reservations",
      {
        project_key: state.projectKey,
        agent_name: state.agentName,
        paths: args.paths,
        file_reservation_ids: reservationIds,
      },
    );

    // Clear stored reservation IDs
    state.reservations = [];
    setState(ctx.sessionID, state);

    // Record successful request
    await recordRateLimitedRequest(state.agentName, "release");

    return `Released ${result.released} reservation(s)`;
  },
});
