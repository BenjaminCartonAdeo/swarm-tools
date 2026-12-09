/**
 * Shared WorkUnit effect fixtures.
 *
 * Mirrors the seeded lifecycle used by `workunit-effects.integration.test.ts`; the
 * reconcile and startup-drain suites reuse the same shapes so a stuck SPOM unit looks
 * identical everywhere.
 */
import { createLibSQLAdapter, type DatabaseAdapter } from "swarm-mail";
import { ensureWorkUnitSchema } from "../src/workunit/schema.js";
import type { HiveCellSnapshot, WorkUnitEffectPorts } from "../src/workunit/effects.js";

/** Databases opened by the seed helpers; closed by {@link closeSeededDatabases}. */
export const seededDatabases: DatabaseAdapter[] = [];

export async function closeSeededDatabases(): Promise<void> {
  await Promise.all(seededDatabases.splice(0).map((db) => db.close?.()));
}

export const HOST = { hostInstanceId: "host-1", hostname: "worker-a", pid: 321 };
export const RECEIPT_JSON = '{"tests":"passed"}';

/** Seeds a minimal mission/unit pair plus one backend_complete effect. */
export async function seedEffect({
  effectId = "effect-1",
  unitId = "unit-1",
  unitState = "PUBLISHING",
  unitFence = 7,
  effectFence = unitFence,
  effectState = "pending",
}: {
  effectId?: string;
  unitId?: string;
  unitState?: "PUBLISHING" | "RETURNING";
  unitFence?: number;
  effectFence?: number;
  effectState?: "pending" | "unknown" | "in_flight";
} = {}): Promise<DatabaseAdapter> {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  seededDatabases.push(db);
  await ensureWorkUnitSchema(db);
  await db.query(
    "INSERT INTO swarmx_missions (id, project, session_id, mission_id, state, fence, created_at, updated_at) VALUES ('mission-1', 'project', 'session', 'mission', 'OPEN', 1, 0, 0)",
  );
  await db.query(
    "INSERT INTO swarmx_work_units (id, project, mission_pk, call_id, idem_key, attempt_no, state, fence, created_at, updated_at) VALUES (?, 'project', 'mission-1', ?, ?, 1, ?, ?, 0, 0)",
    [unitId, `call-${unitId}`, `idem-${unitId}`, unitState, unitFence],
  );
  await db.query(
    "INSERT INTO swarmx_effects (effect_id, unit_id, kind, mandatory, unit_fence, state, attempt, updated_at) VALUES (?, ?, 'backend_complete', 1, ?, ?, 0, 0)",
    [effectId, unitId, effectFence, effectState],
  );
  return db;
}

export interface EffectSeed {
  effectId: string;
  kind: string;
  mandatory: boolean;
  request: unknown;
  operationId?: string;
  state?: string;
  attempt?: number;
}

export interface SeedUnitOptions {
  unitState?: "PUBLISHING" | "RETURNING";
  fence?: number;
  project?: string;
  cellId?: string;
  unitId?: string;
  missionPk?: string;
  missionState?: string;
  sessionId?: string;
  attemptNo?: number;
  workerAgent?: string;
}

/** Seeds one unit with ordered effects for the review/publish/return paths. */
export async function seedUnit(
  effects: EffectSeed[],
  {
    unitState = "PUBLISHING",
    fence = 4,
    project = "proj",
    cellId = "cell-1",
    unitId = "unit-1",
    missionPk = "mission-1",
    missionState = "OPEN",
    sessionId = "session",
    attemptNo = 1,
    workerAgent = "worker",
  }: SeedUnitOptions = {},
): Promise<DatabaseAdapter> {
  const db = await createLibSQLAdapter({ url: ":memory:" });
  seededDatabases.push(db);
  await ensureWorkUnitSchema(db);
  await db.query(
    "INSERT INTO swarmx_missions (id, project, session_id, mission_id, epic_id, state, fence, created_at, updated_at) VALUES (?, ?, ?, 'mission', 'epic-9', ?, 1, 0, 0)",
    [missionPk, project, sessionId, missionState],
  );
  await db.query(
    "INSERT INTO swarmx_work_units (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, state, fence, worker_agent, verification_receipt_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)",
    [unitId, project, missionPk, `call-${unitId}`, cellId, `idem-${unitId}`, attemptNo, unitState, fence, workerAgent, RECEIPT_JSON],
  );
  for (const effect of effects) {
    await db.query(
      "INSERT INTO swarmx_effects (effect_id, unit_id, kind, mandatory, operation_id, unit_fence, state, attempt, request_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
      [
        effect.effectId, unitId, effect.kind, effect.mandatory ? 1 : 0, effect.operationId ?? effect.effectId,
        fence, effect.state ?? "pending", effect.attempt ?? 0, JSON.stringify(effect.request),
      ],
    );
  }
  return db;
}

export interface FakePorts extends WorkUnitEffectPorts {
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  consolidations: unknown[];
  order: string[];
}

export function fakePorts({
  cells = [],
  tool = async () => ({ ok: true }),
  consolidate = async () => ({ ok: true }),
}: {
  cells?: Array<HiveCellSnapshot | null>;
  tool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  consolidate?: () => Promise<unknown>;
} = {}): FakePorts {
  const ports: FakePorts = {
    calls: [],
    consolidations: [],
    order: [],
    async readHiveCell(projectKey, cellId) {
      ports.order.push(`read:${projectKey}:${cellId}`);
      return cells.length > 1 ? cells.shift()! : (cells[0] ?? null);
    },
    async runBackendTool(name, args) {
      ports.calls.push({ name, args });
      ports.order.push(`tool:${name}`);
      return tool(name, args);
    },
    async prepareConsolidation(input) {
      ports.consolidations.push(input);
      ports.order.push("consolidate");
      return consolidate();
    },
  };
  return ports;
}
