/**
 * Agent Mail — tool registry
 */
import { agentmail_init, agentmail_health, agentmail_restart } from "./lifecycle.js";
import {
  agentmail_ack,
  agentmail_inbox,
  agentmail_read_message,
  agentmail_search,
  agentmail_send,
  agentmail_summarize_thread,
} from "./send.js";
import { agentmail_release, agentmail_reserve } from "./reservations.js";

export const agentMailTools = {
  agentmail_init: agentmail_init,
  agentmail_send: agentmail_send,
  agentmail_inbox: agentmail_inbox,
  agentmail_read_message: agentmail_read_message,
  agentmail_summarize_thread: agentmail_summarize_thread,
  agentmail_reserve: agentmail_reserve,
  agentmail_release: agentmail_release,
  agentmail_ack: agentmail_ack,
  agentmail_search: agentmail_search,
  agentmail_health: agentmail_health,
  agentmail_restart: agentmail_restart,
};
