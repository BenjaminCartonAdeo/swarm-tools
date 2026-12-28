/**
 * Coordinator session event log (append-only JSONL).
 *
 * Same mechanism (and same on-disk format) as the swarm plugin's DECISION
 * events, so `swarm log sessions` and the eval scorers read swarmx violations
 * with no translation:
 *
 *   { session_id, epic_id, timestamp, event_type, violation_type, payload }
 *
 * One line per event at `$SWARM_SESSIONS_DIR/<session_id>.jsonl`
 * (default `~/.config/swarm-tools/sessions`). Writing is best-effort: a broken
 * session log must never fail a tool call or leak into a tool result.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Violation families emitted by the dispatch and completion gates. */
export type SessionViolationType =
  | "missing_worker_protocol"
  | "missing_start_time"
  | "non_canonical_project_key"
  | "skip_bypass_attempt";

/**
 * Closed reason-code vocabulary for the WorkUnit event ledger (plan §3.6).
 *
 * Every legal WorkUnit transition maps to exactly one code; free text is never
 * stored here (it stays in the ledger payload and the unit's `reason` column).
 */
export type SwarmxReasonCode =
  | "worker_bound"
  | "worker_submitted"
  | "review_started"
  | "review_approved"
  | "review_changes_requested"
  | "review_rejected"
  | "review_blocked"
  | "review_resumed"
  | "review_timeout"
  | "review_unavailable"
  | "review_waived"
  | "publish_started"
  | "publish_finalized"
  | "return_finalized"
  | "dispatch_failed"
  | "provider_error"
  | "idle_failed"
  | "capability_denied"
  | "environment_blocked"
  | "env_prerequisite_failed"
  | "consolidation_spec_missing"
  | "worker_failed"
  | "publish_failed"
  | "return_failed"
  | "unit_cancelled"
  | "unit_abandoned"
  | "unit_revoked"
  | "lease_expired";

/**
 * Event families written to the `swarmx_events` ledger.
 *
 * `work_unit_transition` is the WorkUnit state machine; the two session
 * families are the coordinator capture (DECISION / VIOLATION), whose JSONL
 * file is now a projection of these rows instead of a parallel source.
 */
export type SwarmxEventType = "work_unit_transition" | "session_decision" | "session_violation";

/** Role that caused a ledger event; concrete identities stay in the payload. */
export type SwarmxEventActor = "worker" | "reviewer" | "coordinator" | "operator" | "system";

/** Lifecycle decision types emitted by the SwarmX mission layer. */
export type SwarmxLifecycleDecisionType =
  | "mission_drafted"
  | "mission_confirmed"
  | "mission_created"
  | "mission_finished"
  | "mission_cancelled"
  | "mission_stale_open"
  | "worker_result_captured"
  | "dispatch_refused";

/** One JSONL record, structurally aligned with the swarm session capture. */
export interface SessionEvent {
  readonly session_id: string;
  readonly epic_id: string;
  readonly timestamp: string;
  readonly event_type: "VIOLATION" | "DECISION";
  readonly violation_type?: SessionViolationType;
  readonly decision_type?: string;
  /** Closed ledger reason code, when the decision mirrors a WorkUnit transition. */
  readonly code?: SwarmxReasonCode;
  /** Correlation id tying the record to a WorkUnit attempt (its `call_id`). */
  readonly correlation_id?: string;
  readonly payload: Record<string, unknown>;
}

/** Sink injected through the runtime; production appends to the JSONL file. */
export type SessionEventSink = (event: SessionEvent) => void;

/** Payload accepted by {@link emitViolation}. */
export interface SessionViolation {
  /** Session the event belongs to; unknown callers fall back to `"unknown"`. */
  readonly sessionID?: string;
  /** Epic/cell scope when the caller knows it (omitted otherwise). */
  readonly epicID?: string;
  readonly violationType: SessionViolationType;
  readonly payload?: Record<string, unknown>;
}

/** Default directory, matching the swarm plugin's session capture. */
const DEFAULT_SESSIONS_DIR = join(homedir(), ".config", "swarm-tools", "sessions");

/** Session directory, overridable with `$SWARM_SESSIONS_DIR` (tests, CI). */
export function sessionEventsDir(): string {
  const override = process.env.SWARM_SESSIONS_DIR?.trim();
  return override !== undefined && override.length > 0 ? override : DEFAULT_SESSIONS_DIR;
}

/** Absolute path of one session's JSONL log. */
export function sessionEventPath(sessionID: string): string {
  return join(sessionEventsDir(), `${sessionID}.jsonl`);
}

/**
 * Builds the production sink: append one JSON line per event.
 *
 * Failures are swallowed on purpose — the session log is audit evidence, not a
 * gate dependency.
 */
export function createSessionEventWriter(): SessionEventSink {
  return (event) => {
    try {
      mkdirSync(sessionEventsDir(), { recursive: true });
      appendFileSync(sessionEventPath(event.session_id), `${JSON.stringify(event)}\n`, "utf-8");
    } catch {
      // Best-effort only. swarmx: intentional-swallow session trace is optional
    }
  };
}

/**
 * Emits a VIOLATION event through the configured sink.
 *
 * @param sink - runtime sink; omitted runtimes are a silent no-op.
 * @param violation - violation family plus scope and payload.
 */
export interface SessionDecision {
  readonly sessionID?: string;
  readonly epicID?: string;
  readonly decisionType: string;
  /** Closed ledger reason code, when the decision mirrors a WorkUnit transition. */
  readonly code?: SwarmxReasonCode;
  /** Correlation id tying the decision to a WorkUnit attempt (its `call_id`). */
  readonly correlationId?: string;
  readonly payload?: Record<string, unknown>;
}

/** Emits a DECISION event through the configured sink (best-effort). */
export function emitDecision(sink: SessionEventSink | undefined, decision: SessionDecision): void {
  if (sink === undefined) return;
  const sessionID = decision.sessionID?.trim();
  try {
    sink({
      session_id: sessionID !== undefined && sessionID.length > 0 ? sessionID : "unknown",
      epic_id: decision.epicID ?? "",
      timestamp: new Date().toISOString(),
      event_type: "DECISION",
      decision_type: decision.decisionType,
      ...(decision.code === undefined ? {} : { code: decision.code }),
      ...(decision.correlationId === undefined ? {} : { correlation_id: decision.correlationId }),
      payload: decision.payload ?? {},
    });
  } catch {
    // A sink failure must never fail the caller. swarmx: intentional-swallow sink is best-effort
  }
}

export function emitViolation(sink: SessionEventSink | undefined, violation: SessionViolation): void {
  if (sink === undefined) return;
  const sessionID = violation.sessionID?.trim();
  try {
    sink({
      session_id: sessionID !== undefined && sessionID.length > 0 ? sessionID : "unknown",
      epic_id: violation.epicID ?? "",
      timestamp: new Date().toISOString(),
      event_type: "VIOLATION",
      violation_type: violation.violationType,
      payload: violation.payload ?? {},
    });
  } catch {
    // A sink failure must never fail the caller. swarmx: intentional-swallow sink is best-effort
  }
}

// ============================================================================
// Ledger projection (plan §3.6): swarmx_events is the source, JSONL is derived
// ============================================================================

/** Minimal ledger row shape the session projection reads (schema.ts `SwarmxEvent`). */
export interface SessionEventLedgerRow {
  readonly event_id: string;
  readonly mission_pk: string;
  readonly unit_id?: string | null;
  readonly cell_id?: string | null;
  readonly type: SwarmxEventType | string;
  readonly code: SwarmxReasonCode | string | null;
  readonly actor: SwarmxEventActor | string | null;
  readonly payload_json: string | null;
  readonly at: number;
  readonly correlation_id: string | null;
}

/** Ledger columns of one captured session event; the JSONL record is the payload. */
export interface SessionEventLedgerEntry {
  readonly type: "session_decision" | "session_violation";
  readonly code?: SwarmxReasonCode;
  readonly actor?: SwarmxEventActor;
  readonly payloadJson: string;
  readonly at: number;
  readonly correlationId?: string;
  /** Mission identity of the event (`epic_id`), or `session:<id>` when unscoped. */
  readonly missionPk?: string;
  /** Cell scope of the event (`epic_id`); omitted when the caller has none. */
  readonly cellId?: string;
}

/**
 * Maps a session event to its ledger entry.
 *
 * The whole JSONL record is kept in `payload_json` so the projection is
 * lossless: no consumer of the file sees a changed line shape.
 */
export function sessionEventToLedgerEntry(event: SessionEvent): SessionEventLedgerEntry {
  const parsed = Date.parse(event.timestamp);
  const epic = event.epic_id.trim();
  return {
    type: event.event_type === "VIOLATION" ? "session_violation" : "session_decision",
    ...(event.code === undefined ? {} : { code: event.code }),
    actor: "coordinator",
    payloadJson: JSON.stringify(event),
    at: Number.isNaN(parsed) ? Date.now() : parsed,
    ...(event.correlation_id === undefined ? {} : { correlationId: event.correlation_id }),
    missionPk: epic.length > 0 ? epic : `session:${event.session_id}`,
    ...(epic.length === 0 ? {} : { cellId: epic }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStoredSessionEvent(payloadJson: string | null): Partial<SessionEvent> {
  if (payloadJson === null) return {};
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    return isRecord(parsed) ? (parsed as Partial<SessionEvent>) : {};
  } catch {
    return {};
  }
}

/**
 * Projects one ledger row back to the JSONL record.
 *
 * Columns win over the stored payload (`at`, `code`, `correlation_id`), the
 * remainder comes from `payload_json`. Optional keys are only emitted when
 * defined, so the line shape stays exactly the one `emitDecision` produced.
 */
export function projectLedgerRowToSessionEvent(row: SessionEventLedgerRow): SessionEvent {
  const stored = parseStoredSessionEvent(row.payload_json);
  const eventType: SessionEvent["event_type"] =
    row.type === "session_violation" || stored.event_type === "VIOLATION" ? "VIOLATION" : "DECISION";
  const code = (row.code ?? stored.code) as SwarmxReasonCode | undefined;
  const correlationId = row.correlation_id ?? stored.correlation_id;
  const payload = isRecord(stored.payload) ? stored.payload : {};
  return {
    session_id: typeof stored.session_id === "string" && stored.session_id.length > 0 ? stored.session_id : "unknown",
    epic_id: typeof stored.epic_id === "string" ? stored.epic_id : (row.cell_id ?? ""),
    timestamp: new Date(row.at).toISOString(),
    event_type: eventType,
    ...(eventType === "VIOLATION"
      ? stored.violation_type === undefined
        ? {}
        : { violation_type: stored.violation_type }
      : stored.decision_type === undefined
        ? {}
        : { decision_type: stored.decision_type }),
    ...(code === undefined || code === null ? {} : { code }),
    ...(correlationId === undefined || correlationId === null ? {} : { correlation_id: correlationId }),
    payload,
  };
}

/** Appends one entry to the ledger and returns the stored row. */
export type SessionEventLedgerAppend = (entry: SessionEventLedgerEntry) => SessionEventLedgerRow;

/** Async append surface (a database write); the sink queues these in order. */
export type AsyncSessionEventLedgerAppend = (
  entry: SessionEventLedgerEntry,
) => Promise<SessionEventLedgerRow>;

/** Ledger-first sink injected through the runtime. */
export interface LedgerSessionEventSink extends SessionEventSink {
  /** Resolves once every append queued so far has settled (projection included). */
  drain(): Promise<void>;
  /** Appends queued but not yet settled. */
  pending(): number;
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as { then?: unknown }).then === "function";
}

/**
 * Builds a sink that writes the ledger first, then the JSONL projection of the
 * stored row. The file is never written from the caller's event directly.
 *
 * A synchronous append keeps the caller's write synchronous (tests, in-memory
 * adapters). An async append (the database) is queued and awaited in emission
 * order, so {@link SessionEventSink} stays synchronous for its 15 callsites
 * and {@link LedgerSessionEventSink.drain} exposes completion to shutdown and
 * tests.
 */
export function createLedgerSessionEventSink(
  append: SessionEventLedgerAppend | AsyncSessionEventLedgerAppend,
  write: SessionEventSink = createSessionEventWriter(),
): LedgerSessionEventSink {
  let tail: Promise<void> = Promise.resolve();
  let queued = 0;
  let asyncMode = false;

  const project = (row: SessionEventLedgerRow): void => {
    try {
      write(projectLedgerRowToSessionEvent(row));
    } catch {
      // swarmx: intentional-swallow projection is best-effort, a broken file must never fail the tool call
    }
  };

  const enqueue = (run: () => Promise<void>): void => {
    queued += 1;
    tail = tail
      .then(run)
      .catch(() => {
        // swarmx: intentional-swallow the ledger or the file may fail, the caller never does
      })
      .finally(() => {
        queued -= 1;
      });
  };

  const sink = (event: SessionEvent): void => {
    let entry: SessionEventLedgerEntry;
    try {
      entry = sessionEventToLedgerEntry(event);
    } catch {
      return;
    }
    if (asyncMode) {
      enqueue(async () => project(await (append as AsyncSessionEventLedgerAppend)(entry)));
      return;
    }
    try {
      const result = (append as SessionEventLedgerAppend | AsyncSessionEventLedgerAppend)(entry);
      if (isPromiseLike(result)) {
        asyncMode = true;
        enqueue(async () => project(await result));
      } else {
        project(result);
      }
    } catch {
      // swarmx: intentional-swallow a ledger failure must never fail the caller
    }
  };

  return Object.assign(sink, {
    drain: async (): Promise<void> => {
      while (queued > 0) await tail;
    },
    pending: (): number => queued,
  });
}

/** Options of {@link createDatabaseSessionEventAppend}. */
export interface DatabaseSessionEventAppendOptions {
  /** Fallback mission key when the entry carries none. */
  readonly missionPk?: string;
  /** Fallback cell id when the entry carries none. */
  readonly cellId?: string;
  /** Generator of the ledger primary key (tests inject a deterministic one). */
  readonly newEventId?: () => string;
}

/**
 * Builds the production async append: insert the session event into
 * `swarmx_events`, then read the persisted row back.
 *
 * The sink projects the *returned* row, so the JSONL line can never disagree
 * with the ledger (columns win over the stored payload).
 */
export function createDatabaseSessionEventAppend(
  db: LedgerQueryable,
  options: DatabaseSessionEventAppendOptions = {},
): AsyncSessionEventLedgerAppend {
  const newEventId = options.newEventId ?? (() => `session:${randomUUID()}`);
  return async (entry) => {
    const eventId = newEventId();
    await db.query(
      `INSERT INTO swarmx_events
         (event_id, mission_pk, unit_id, cell_id, type, code, actor, payload_json, at, correlation_id)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(event_id) DO NOTHING`,
      [
        eventId,
        entry.missionPk ?? options.missionPk ?? "session",
        entry.cellId ?? options.cellId ?? null,
        entry.type,
        entry.code ?? null,
        entry.actor ?? null,
        entry.payloadJson,
        entry.at,
        entry.correlationId ?? null,
      ],
    );
    const stored = await db.query<SessionEventLedgerRow>(
      `SELECT event_id, mission_pk, unit_id, cell_id, type, code, actor, payload_json, at, correlation_id
         FROM swarmx_events WHERE event_id = ?`,
      [eventId],
    );
    const row = stored.rows[0];
    if (row === undefined) {
      throw new Error(`swarmx_events row ${eventId} missing after append`);
    }
    return row;
  };
}

/** Minimal async query surface (swarm-mail `DatabaseAdapter` satisfies it). */
export interface LedgerQueryable {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/** Scope of one JSONL projection. */
export interface LedgerProjectionOptions {
  /** Only project rows whose stored record belongs to this session. */
  readonly sessionId?: string;
  /** Restrict to one mission (`swarmx_events.mission_pk`). */
  readonly missionPk?: string;
  /** Restrict to one dispatch token (`swarmx_events.correlation_id`). */
  readonly correlationId?: string;
  /** Target file; defaults to the session's JSONL path. */
  readonly outputPath?: string;
}

function existingLineCounts(path: string): Map<string, number> {
  const counts = new Map<string, number>();
  if (!existsSync(path)) return counts;
  const content = readFileSync(path, "utf-8");
  for (const line of content.split("\n")) {
    if (line.length === 0) continue;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

/**
 * Projects the session capture rows of `swarmx_events` into the JSONL file.
 *
 * Incremental and idempotent: a line already present is never appended twice,
 * and no line is ever produced from anything but a ledger row. Returns how many
 * rows were read and how many lines were actually appended.
 */
export async function projectLedgerToSessionJsonl(
  db: LedgerQueryable,
  options: LedgerProjectionOptions = {},
): Promise<{ rows: number; written: number; path: string }> {
  const filters = ["type IN ('session_decision', 'session_violation')"];
  const params: unknown[] = [];
  if (options.missionPk !== undefined) {
    filters.push("mission_pk = ?");
    params.push(options.missionPk);
  }
  if (options.correlationId !== undefined) {
    filters.push("correlation_id = ?");
    params.push(options.correlationId);
  }
  const result = await db.query<SessionEventLedgerRow>(
    `SELECT event_id, mission_pk, unit_id, cell_id, type, code, actor, payload_json, at, correlation_id
       FROM swarmx_events
      WHERE ${filters.join(" AND ")}
      ORDER BY at, event_id`,
    params,
  );
  const events = result.rows
    .map(projectLedgerRowToSessionEvent)
    .filter((event) => options.sessionId === undefined || event.session_id === options.sessionId);
  const path = options.outputPath ?? sessionEventPath(options.sessionId ?? "unknown");
  const remaining = existingLineCounts(path);
  const missing: string[] = [];
  for (const event of events) {
    const line = JSON.stringify(event);
    const already = remaining.get(line) ?? 0;
    if (already > 0) {
      remaining.set(line, already - 1);
      continue;
    }
    missing.push(line);
  }
  if (missing.length > 0) {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${missing.join("\n")}\n`, "utf-8");
  }
  return { rows: result.rows.length, written: missing.length, path };
}

/** Per-unit completeness of the WorkUnit event ledger. */
export interface LedgerUnitCompleteness {
  readonly unitId: string;
  readonly fence: number;
  readonly events: number;
  readonly firstEventFence: number | null;
  readonly complete: boolean;
}

/** Mission-wide completeness of the WorkUnit event ledger (plan §3.6 invariant). */
export interface LedgerCompleteness {
  readonly missionPk: string | null;
  readonly units: LedgerUnitCompleteness[];
  readonly complete: boolean;
}

function eventFence(eventId: string, payloadJson: string | null): number | null {
  const stored = parseStoredSessionEvent(payloadJson) as { fence?: unknown };
  if (typeof stored.fence === "number") return stored.fence;
  const separator = eventId.lastIndexOf(":");
  if (separator < 0) return null;
  const parsed = Number.parseInt(eventId.slice(separator + 1), 10);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Checks the P6 invariant: every WorkUnit transition has exactly one event.
 *
 * A unit's ledger is complete when the event fences form exactly the
 * contiguous range `firstEventFence..unit.fence` with no duplicate. Units that
 * never transitioned (`fence === 0`) are complete with no event.
 */
export async function checkLedgerCompleteness(
  db: LedgerQueryable,
  missionPk?: string,
): Promise<LedgerCompleteness> {
  const missionFilter = missionPk === undefined ? "" : " WHERE mission_pk = ?";
  const missionParams = missionPk === undefined ? [] : [missionPk];
  const units = await db.query<{ id: string; fence: number }>(
    `SELECT id, fence FROM swarmx_work_units${missionFilter} ORDER BY id`,
    missionParams,
  );
  const events = await db.query<{ unit_id: string | null; event_id: string; payload_json: string | null }>(
    `SELECT unit_id, event_id, payload_json FROM swarmx_events
      WHERE type = 'work_unit_transition' AND unit_id IS NOT NULL${
        missionPk === undefined ? "" : " AND mission_pk = ?"
      }
      ORDER BY at, event_id`,
    missionParams,
  );
  const fencesByUnit = new Map<string, number[]>();
  for (const event of events.rows) {
    if (event.unit_id === null) continue;
    const fence = eventFence(event.event_id, event.payload_json);
    if (fence === null) continue;
    const list = fencesByUnit.get(event.unit_id) ?? [];
    list.push(fence);
    fencesByUnit.set(event.unit_id, list);
  }
  const details = units.rows.map((unit): LedgerUnitCompleteness => {
    const fences = (fencesByUnit.get(unit.id) ?? []).sort((a, b) => a - b);
    const first = fences[0] ?? null;
    if (first === null) {
      return { unitId: unit.id, fence: unit.fence, events: 0, firstEventFence: null, complete: unit.fence === 0 };
    }
    const unique = new Set(fences);
    const expected = unit.fence - first + 1;
    const complete = unique.size === fences.length && fences.length === expected && fences[fences.length - 1] === unit.fence;
    return { unitId: unit.id, fence: unit.fence, events: fences.length, firstEventFence: first, complete };
  });
  return { missionPk: missionPk ?? null, units: details, complete: details.every((unit) => unit.complete) };
}
