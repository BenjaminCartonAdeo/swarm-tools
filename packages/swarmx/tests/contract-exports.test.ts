/**
 * Contract tests for helpers historically exported by four swarmx modules.
 *
 * These modules used to define `isRecord` / `sha256` locally. They now expose
 * thin local wrappers delegating to `workunit/commands/json.ts`, and downstream
 * callers still import them from the historical module paths.
 */
import { describe, expect, test } from "bun:test";

import { isRecord as isRecordFromStorage } from "../src/state/storage";
import { isRecord as isRecordFromEffectsShared } from "../src/workunit/effects/shared";
import { isRecord as isRecordFromStoreShared } from "../src/workunit/store/shared";
import { sha256 } from "../src/workunit/migrate/writers";

const isRecordModules = [
  ["state/storage", isRecordFromStorage],
  ["workunit/effects/shared", isRecordFromEffectsShared],
  ["workunit/store/shared", isRecordFromStoreShared],
] as const;

describe("historical isRecord exports", () => {
  for (const [name, isRecord] of isRecordModules) {
    describe(name, () => {
      test("accepts plain objects", () => {
        expect(isRecord({})).toBe(true);
        expect(isRecord({ id: "cell-1" })).toBe(true);
      });

      test("rejects null and undefined", () => {
        expect(isRecord(null)).toBe(false);
        expect(isRecord(undefined)).toBe(false);
      });

      test("rejects arrays and primitives", () => {
        expect(isRecord([])).toBe(false);
        expect(isRecord([1, 2])).toBe(false);
        expect(isRecord("text")).toBe(false);
        expect(isRecord(42)).toBe(false);
      });
    });
  }
});

describe("historical sha256 export", () => {
  const expected = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

  test("hashes deterministically", () => {
    expect(sha256("hello")).toBe(expected);
    expect(sha256("hello")).toBe(sha256("hello"));
    expect(sha256("hello")).toHaveLength(64);
  });

  test("distinguishes different inputs", () => {
    expect(sha256("hello")).not.toBe(sha256("hello!"));
  });
});
