/**
 * Compaction hook — session message scanning
 *
 * Reads completed tool parts from the OpenCode session and extracts swarm
 * state (epic id/title, agent name, subtasks) from the actual tool calls.
 */
import { getCompactionLogger } from "./logger.js";

// ============================================================================
// SDK Message Scanning
// ============================================================================

/**
 * Tool part with completed state containing input/output
 */
interface ToolPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: "tool";
  callID: string;
  tool: string;
  state: ToolState;
}

/**
 * Tool state (completed tools have input/output we need)
 */
type ToolState =
  | {
      status: "completed";
      input: { [key: string]: unknown };
      output: string;
      title: string;
      metadata: { [key: string]: unknown };
      time: { start: number; end: number };
    }
  | {
      status: string;
      [key: string]: unknown;
    };

/**
 * SDK Client type (minimal interface for scanSessionMessages)
 * 
 * The actual SDK client uses a more complex Options-based API:
 * client.session.messages({ path: { id: sessionID }, query: { limit } })
 * 
 * We accept `unknown` and handle the type internally to avoid
 * tight coupling to SDK internals.
 */
export type OpencodeClient = unknown;

/**
 * Scanned swarm state extracted from session messages
 */
export interface ScannedSwarmState {
  epicId?: string;
  epicTitle?: string;
  projectPath?: string;
  agentName?: string;
  subtasks: Map<
    string,
    { title: string; status: string; worker?: string; files?: string[] }
  >;
  lastAction?: { tool: string; args: unknown; timestamp: number };
}

/**
 * Scan session messages for swarm state using SDK client
 *
 * Extracts swarm coordination state from actual tool calls:
 * - swarm_spawn_subtask → subtask tracking
 * - swarmmail_init → agent name, project path
 * - hive_create_epic → epic ID and title
 * - swarm_status → epic reference
 * - swarm_complete → subtask completion
 *
 * @param client - OpenCode SDK client (undefined if not available)
 * @param sessionID - Session to scan
 * @param limit - Max messages to fetch (default 100)
 * @returns Extracted swarm state
 */
export async function scanSessionMessages(
  client: OpencodeClient,
  sessionID: string,
  limit: number = 100,
): Promise<ScannedSwarmState> {
  const state: ScannedSwarmState = {
    subtasks: new Map(),
  };

  if (!client) {
    return state;
  }

  try {
    // SDK client uses Options-based API: { path: { id }, query: { limit } }
    const sdkClient = client as {
      session: {
        messages: (opts: {
          path: { id: string };
          query?: { limit?: number };
        }) => Promise<{ data?: Array<{ info: unknown; parts: ToolPart[] }> }>;
      };
    };

    const response = await sdkClient.session.messages({
      path: { id: sessionID },
      query: { limit },
    });

    const messages = response.data || [];

    for (const message of messages) {
      for (const part of message.parts) {
        if (part.type !== "tool" || part.state.status !== "completed") {
          continue;
        }

        const { tool, state: toolState } = part;
        const { input, output, time } = toolState as Extract<
          ToolState,
          { status: "completed" }
        >;

        // Track last action
        state.lastAction = {
          tool,
          args: input,
          timestamp: time.end,
        };

        // Extract swarm state based on tool type
        switch (tool) {
          case "hive_create_epic": {
            try {
              const parsed = JSON.parse(output);
              if (parsed.epic?.id) {
                state.epicId = parsed.epic.id;
              }
              if (input.epic_title && typeof input.epic_title === "string") {
                state.epicTitle = input.epic_title;
              }
            } catch {
              // Invalid JSON, skip
            }
            break;
          }

          case "swarmmail_init": {
            try {
              const parsed = JSON.parse(output);
              if (parsed.agent_name) {
                state.agentName = parsed.agent_name;
              }
              if (parsed.project_key) {
                state.projectPath = parsed.project_key;
              }
            } catch {
              // Invalid JSON, skip
            }
            break;
          }

          case "swarm_spawn_subtask": {
            const beadId = input.bead_id as string | undefined;
            const epicId = input.epic_id as string | undefined;
            const title = input.subtask_title as string | undefined;
            const files = input.files as string[] | undefined;

            if (beadId && title) {
              let worker: string | undefined;
              try {
                const parsed = JSON.parse(output);
                worker = parsed.worker;
              } catch {
                // No worker in output
              }

              state.subtasks.set(beadId, {
                title,
                status: "spawned",
                worker,
                files,
              });

              if (epicId && !state.epicId) {
                state.epicId = epicId;
              }
            }
            break;
          }

          case "swarm_complete": {
            const beadId = input.bead_id as string | undefined;
            if (beadId && state.subtasks.has(beadId)) {
              const existing = state.subtasks.get(beadId)!;
              state.subtasks.set(beadId, {
                ...existing,
                status: "completed",
              });
            }
            break;
          }

          case "swarm_status": {
            const epicId = input.epic_id as string | undefined;
            if (epicId && !state.epicId) {
              state.epicId = epicId;
            }
            const projectKey = input.project_key as string | undefined;
            if (projectKey && !state.projectPath) {
              state.projectPath = projectKey;
            }
            break;
          }
        }
      }
    }
  } catch (error) {
    getCompactionLogger().debug(
      {
        error: error instanceof Error ? error.message : String(error),
      },
      "SDK message scanning failed",
    );
    // SDK not available or error fetching messages - return what we have
  }

  return state;
}
