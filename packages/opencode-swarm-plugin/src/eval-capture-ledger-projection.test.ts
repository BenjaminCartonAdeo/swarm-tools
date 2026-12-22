import { describe, expect, test } from "bun:test";
import { projectPersistedCoordinatorEvent, type CoordinatorEvent } from "./eval-capture";

describe("P6 JSONL capture is a projection of the persisted event", () => {
  test("a DECISION is projected from the stored record, not the caller object", () => {
    const projected = projectPersistedCoordinatorEvent({
      type: "coordinator_decision",
      project_key: "/p",
      timestamp: Date.parse("2026-12-21T10:00:00.000Z"),
      session_id: "ses-1",
      epic_id: "epic-1",
      event_type: "DECISION",
      decision_type: "strategy_selected",
      payload: { strategy: "file-based", enriched_by_store: true },
      id: 42,
      sequence: 7,
    });
    expect(projected).toEqual({
      session_id: "ses-1",
      epic_id: "epic-1",
      timestamp: "2026-12-21T10:00:00.000Z",
      event_type: "DECISION",
      decision_type: "strategy_selected",
      payload: { strategy: "file-based", enriched_by_store: true },
    });
    expect("id" in projected).toBe(false);
    expect("sequence" in projected).toBe(false);
    expect("project_key" in projected).toBe(false);
  });

  test("a VIOLATION keeps its violation type and omits decision fields", () => {
    const projected = projectPersistedCoordinatorEvent({
      timestamp: Date.parse("2026-12-21T10:00:00.000Z"),
      session_id: "ses-1",
      event_type: "VIOLATION",
      violation_type: "coordinator_edited_file",
      payload: { file: "src/bad.ts" },
    });
    expect(projected).toEqual({
      session_id: "ses-1",
      epic_id: "",
      timestamp: "2026-12-21T10:00:00.000Z",
      event_type: "VIOLATION",
      violation_type: "coordinator_edited_file",
      payload: { file: "src/bad.ts" },
    } satisfies CoordinatorEvent);
  });

  test("a COMPACTION keeps its compaction type", () => {
    const projected = projectPersistedCoordinatorEvent({
      timestamp: Date.parse("2026-12-21T10:00:00.000Z"),
      session_id: "ses-1",
      epic_id: "epic-1",
      event_type: "COMPACTION",
      compaction_type: "detection_complete",
      payload: { confidence: "high" },
    });
    expect(projected).toMatchObject({
      event_type: "COMPACTION",
      compaction_type: "detection_complete",
      payload: { confidence: "high" },
    });
  });
});
