import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSessionEventWriter, emitDecision } from "../src/session-events";

const dir = mkdtempSync(join(tmpdir(), "swarmx-events-"));
const previous = process.env.SWARM_SESSIONS_DIR;
process.env.SWARM_SESSIONS_DIR = dir;

afterAll(() => {
  if (previous === undefined) delete process.env.SWARM_SESSIONS_DIR;
  else process.env.SWARM_SESSIONS_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});

test("emitDecision writes a DECISION event", () => {
  const sink = createSessionEventWriter();
  emitDecision(sink, {
    sessionID: "ses-1",
    epicID: "epic-1",
    decisionType: "review_approved",
    payload: { task_id: "cell-1" },
  });

  const event = JSON.parse(readFileSync(join(dir, "ses-1.jsonl"), "utf8").trim());
  expect(event.event_type).toBe("DECISION");
  expect(event.decision_type).toBe("review_approved");
  expect(event.payload.task_id).toBe("cell-1");
});

test("emitDecision writes SwarmX lifecycle decision types and payloads", () => {
  const sink = createSessionEventWriter();
  const types = [
    "mission_drafted",
    "mission_confirmed",
    "mission_created",
    "mission_finished",
    "mission_cancelled",
    "mission_stale_open",
    "worker_result_captured",
    "dispatch_refused",
  ] as const;

  for (const decisionType of types) {
    emitDecision(sink, {
      sessionID: "ses-lifecycle",
      epicID: "epic-lifecycle",
      decisionType,
      payload: { decisionType, mission_id: `swarmx-${"a".repeat(64)}` },
    });
  }

  const events = readFileSync(join(dir, "ses-lifecycle.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events.map((event) => event.decision_type)).toEqual([...types]);
  expect(events.every((event) => event.event_type === "DECISION")).toBe(true);
  expect(events.every((event) => event.session_id === "ses-lifecycle")).toBe(true);
  expect(events.every((event) => event.epic_id === "epic-lifecycle")).toBe(true);
  expect(events[0].payload.decisionType).toBe("mission_drafted");
});
