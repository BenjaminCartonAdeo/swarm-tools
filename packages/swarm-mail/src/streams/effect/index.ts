/**
 * Effect services for swarm-mail streams.
 */

export {
  cleanupDeferreds,
  createDeferred,
  DurableDeferred,
  DurableDeferredLive,
  NotFoundError,
  rejectDeferred,
  resolveDeferred,
  TimeoutError,
} from "./deferred";
export type { DeferredConfig, DeferredHandle } from "./deferred";
