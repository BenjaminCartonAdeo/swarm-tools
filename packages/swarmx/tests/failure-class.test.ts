import { describe, expect, test } from "bun:test";
import { classifyFailure } from "../src/workunit/failure-class.js";
import { CellBusyError } from "../src/workunit/store/errors.js";

describe("classifyFailure", () => {
  test.each([
    ["prompt_mismatch refusal", new Error("dispatch refused: prompt_mismatch at offset 12"), "contract"],
    ["empty idle outcome event", { idle_outcome: "failed", content: [] }, "transient"],
    ["empty idle outcome nested result", { result: { idle_outcome: "failed", content: [] } }, "transient"],
    ["empty idle outcome serialized", '{"idle_outcome":"failed","content":[]}', "transient"],
    ["empty idle outcome with contract marker", { idle_outcome: "failed", content: [], error: "prompt_mismatch" }, "contract"],
    ["empty idle outcome with 401", { idle_outcome: "failed", content: [], error: "HTTP 401 Unauthorized" }, "environment_blocked"],
    ["provider 429 transient", new Error("provider.go-active HTTP 429 Too Many Requests"), "transient"],
    ["provider no-route transient", new Error("provider.no-route: model unavailable"), "transient"],
    ["CellBusyError transient", new CellBusyError("cell-1"), "transient"],
    ["SQLITE_BUSY transient", new Error("SQLITE_BUSY: database is locked"), "transient"],
    ["network transient", new Error("fetch failed: ECONNRESET"), "transient"],
    ["artifactory 401 blocked", new Error("Artifactory returned HTTP 401 Unauthorized"), "environment_blocked"],
    ["artifactory 403 blocked", new Error("403 Forbidden from Artifactory"), "environment_blocked"],
    ["jdk 21 maven profile blocked", new Error("JDK 21 requis pour le profil maven"), "environment_blocked"],
    ["mcp down blocked", new Error("MCP server is down (connection refused)"), "environment_blocked"],
    ["removed endpoint blocked", new Error("endpoint retiré par le fournisseur"), "environment_blocked"],
    ["unknown terminal", new Error("unexpected parser crash"), "terminal"],
  ] as const)("%s", (_label, input, expected) => {
    expect(classifyFailure(input)).toBe(expected);
  });

  test("strict priority: environment_blocked (401) wins over transient (429)", () => {
    expect(classifyFailure(new Error("HTTP 429 rate limited; retry hit HTTP 401 Unauthorized"))).toBe(
      "environment_blocked",
    );
  });

  test("strict priority: contract wins over environment_blocked and transient", () => {
    expect(
      classifyFailure(new Error("prompt_mismatch after HTTP 401 and HTTP 429")),
    ).toBe("contract");
    expect(classifyFailure({ idle_outcome: "failed", content: [], error: "HTTP 401" })).toBe("environment_blocked");
    expect(classifyFailure({ idle_outcome: "failed", content: [], error: "contract_violation: HTTP 429" })).toBe("contract");
  });

  test("strict priority: transient wins over terminal", () => {
    expect(classifyFailure({ message: "timeout", code: "weird" })).toBe("transient");
  });

  test.each([
    ["bare failed outcome with empty content", { outcome: "failed", content: [] }, "transient"],
    ["failed outcome nested under cause", { cause: { idle_outcome: "failed", content: [] } }, "transient"],
    ["type idle_outcome failed with blank string content", { type: "idle_outcome", outcome: "failed", content: "   " }, "transient"],
    ["kind idle_outcome failed with empty array content", { kind: "idle_outcome", outcome: "failed", content: [] }, "transient"],
    ["camelCase idleOutcome failed", { idleOutcome: "failed", content: [] }, "transient"],
    ["unquoted serialized idle failure", "idle_outcome: failed, content: []", "transient"],
    [
      "idle failure at depth 4",
      { result: { result: { result: { result: { idle_outcome: "failed", content: [] } } } } },
      "transient",
    ],
    [
      "idle failure beyond depth 4",
      { result: { result: { result: { result: { result: { idle_outcome: "failed", content: [] } } } } } },
      "terminal",
    ],
    ["failed outcome with non-empty array content", { idle_outcome: "failed", content: ["x"] }, "terminal"],
    ["failed outcome with non-empty string content", { idle_outcome: "failed", content: "x" }, "terminal"],
    ["failed outcome without content field", { idle_outcome: "failed" }, "terminal"],
    ["non-failed idle outcome with empty content", { idle_outcome: "completed", content: [] }, "terminal"],
  ] as const)("idle failure predicate: %s", (_label, input, expected) => {
    expect(classifyFailure(input)).toBe(expected);
  });
});
