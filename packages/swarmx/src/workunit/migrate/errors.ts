/** Typed conflicts raised by the legacy lifecycle import. */

/** A legacy row collides with a different existing row (identity or uniqueness); nothing is tombstoned. */
export class LegacyImportConflictError extends Error {
  readonly project: string;
  readonly rowId: string;
  constructor(project: string, table: string, rowId: string, detail: string) {
    super(`Legacy import conflict in ${table} for ${project}/${rowId}: ${detail}`);
    this.name = "LegacyImportConflictError";
    this.project = project;
    this.rowId = rowId;
  }
}

/** A native live mission already owns the session; importing would orphan legacy attempts. */
export class LegacyMissionConflictError extends Error {
  readonly project: string;
  readonly sessionId: string;
  readonly existingMissionPk: string;
  constructor(project: string, sessionId: string, existingMissionPk: string) {
    super(`Legacy mission for ${project}/${sessionId} conflicts with live mission ${existingMissionPk}`);
    this.name = "LegacyMissionConflictError";
    this.project = project;
    this.sessionId = sessionId;
    this.existingMissionPk = existingMissionPk;
  }
}
