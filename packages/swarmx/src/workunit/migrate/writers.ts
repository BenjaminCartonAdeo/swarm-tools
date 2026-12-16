/** Deterministic insert/replay primitives for the legacy lifecycle import. */
import type { DatabaseAdapter } from "swarm-mail";
import { sha256 as sha256Value } from "../commands/json.js";

import { LegacyImportConflictError } from "./errors.js";

/** Local contract wrapper delegating to the canonical JSON hash helper. */
export function sha256(value: string): string {
  return sha256Value(value);
}

function isUniqueViolation(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message} ${String(Reflect.get(error, "code") ?? "")}` : String(error);
  return /UNIQUE constraint|SQLITE_CONSTRAINT/i.test(text);
}

/** Inserts with `ON CONFLICT(id) DO NOTHING`; any other uniqueness violation is a typed conflict. */
export async function insertById(
  db: DatabaseAdapter,
  project: string,
  table: string,
  id: string,
  sql: string,
  params: unknown[],
): Promise<boolean> {
  try {
    return (await db.query(sql, params)).rows.length > 0;
  } catch (error) {
    if (isUniqueViolation(error)) throw new LegacyImportConflictError(project, table, id, "uniqueness conflict");
    throw error;
  }
}

/** Primary-key replay must match the immutable identity the import would have written. */
export async function assertSameIdentity(
  db: DatabaseAdapter,
  project: string,
  table: string,
  id: string,
  expected: Record<string, unknown>,
): Promise<void> {
  const columns = Object.keys(expected);
  const result = await db.query(`SELECT ${columns.join(", ")} FROM ${table} WHERE id = ?`, [id]);
  const row: unknown = result.rows[0];
  if (typeof row !== "object" || row === null) {
    throw new LegacyImportConflictError(project, table, id, "row vanished during replay");
  }
  for (const column of columns) {
    const actual = Reflect.get(row, column) ?? null;
    if (actual !== (expected[column] ?? null)) {
      throw new LegacyImportConflictError(project, table, id, `existing ${column} differs`);
    }
  }
}
