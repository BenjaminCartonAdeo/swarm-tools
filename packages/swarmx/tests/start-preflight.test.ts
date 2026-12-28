import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  detectProfile,
  javaMajor,
  realPreflightPorts,
  runEnvironmentPreflight,
  runPreflight,
  type EnvironmentSnapshot,
  type PreflightCheck,
  type PreflightPorts,
  type Profile,
} from "../src/start/preflight";
import { redact } from "../src/cli/redact";
import { DispatchGateError, type SwarmxRuntime } from "../src/types";
import { buildDraft, type DraftToolDeps } from "../src/start/mission-draft";
import { createDispatchHooks } from "../src/hooks/dispatch-hooks";
import type { LegacyMissionStateStore } from "../src/state";
import type { WorkUnitRuntime } from "../src/workunit/ports";
import type { SessionEvent } from "../src/session-events";
import type { CellSpec, CellKind } from "../src/start/types";

const roots: string[] = [];

async function fixture(files: readonly string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "swarmx-preflight-"));
  roots.push(dir);
  for (const file of files) {
    const target = join(dir, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, "", "utf8");
  }
  return dir;
}

function workCell(key: string, files: string[], kind: CellKind = "work"): CellSpec {
  return {
    key,
    title: key,
    description: key,
    files,
    depends_on: [],
    kind,
  };
}

interface FakePortsOptions {
  available?: readonly string[];
  git?: { dirty: boolean; files: string[] } | null;
}

/** Real file system (on the temp fixture), faked PATH and git. */
function fakePorts(options: FakePortsOptions = {}): PreflightPorts {
  const available = options.available ?? [];
  return {
    exists: (path) => existsSync(path),
    which: (command) => (available.includes(command) ? `/usr/bin/${command}` : null),
    gitStatus: async () => (options.git === undefined ? { dirty: false, files: [] } : options.git),
  };
}

function check(checks: readonly PreflightCheck[], name: string): PreflightCheck | undefined {
  return checks.find((c) => c.name === name);
}

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

describe("detectProfile", () => {
  const table: readonly [string, Profile][] = [
    ["pom.xml", "maven"],
    ["build.gradle", "gradle"],
    ["build.gradle.kts", "gradle"],
    ["settings.gradle", "gradle"],
    ["settings.gradle.kts", "gradle"],
    ["go.mod", "go"],
    ["pyproject.toml", "python"],
    ["requirements.txt", "python"],
    ["setup.py", "python"],
    ["package.json", "node"],
  ];

  test("each marker file selects its profile", async () => {
    for (const [marker, expected] of table) {
      const root = await fixture([marker]);
      expect(detectProfile(root, { exists: existsSync })).toBe(expected);
    }
  });

  test("an empty directory is generic", async () => {
    const root = await fixture([]);
    expect(detectProfile(root, { exists: existsSync })).toBe("generic");
  });

  test("pom.xml wins over package.json (detection order)", async () => {
    const root = await fixture(["pom.xml", "package.json"]);
    expect(detectProfile(root, { exists: existsSync })).toBe("maven");
  });
});

describe("runPreflight build tool", () => {
  test("maven without ./mvnw and without mvn blocks", async () => {
    const root = await fixture(["pom.xml"]);
    const checks = await runPreflight({ root, cells: [] }, fakePorts({ available: [] }));
    const build = check(checks, "build_tool");
    expect(build).toBeDefined();
    expect(build?.ok).toBe(false);
    expect(build?.severity).toBe("block");
    expect(build?.detail).toContain("mvn");
  });

  test("maven with ./mvnw in the root passes", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const checks = await runPreflight({ root, cells: [] }, fakePorts({ available: [] }));
    expect(check(checks, "build_tool")?.ok).toBe(true);
  });

  test("maven with mvn on PATH passes", async () => {
    const root = await fixture(["pom.xml"]);
    const checks = await runPreflight({ root, cells: [] }, fakePorts({ available: ["mvn"] }));
    expect(check(checks, "build_tool")?.ok).toBe(true);
  });

  test("gradle falls back from ./gradlew to gradle", async () => {
    const root = await fixture(["build.gradle.kts"]);
    const missing = await runPreflight({ root, cells: [] }, fakePorts({ available: [] }));
    expect(check(missing, "build_tool")?.ok).toBe(false);
    const present = await runPreflight({ root, cells: [] }, fakePorts({ available: ["gradle"] }));
    expect(check(present, "build_tool")?.ok).toBe(true);
  });

  test("go needs the go command", async () => {
    const root = await fixture(["go.mod"]);
    const missing = await runPreflight({ root, cells: [] }, fakePorts({ available: [] }));
    expect(check(missing, "build_tool")?.ok).toBe(false);
    const present = await runPreflight({ root, cells: [] }, fakePorts({ available: ["go"] }));
    expect(check(present, "build_tool")?.ok).toBe(true);
  });

  test("python accepts uv or python3", async () => {
    const root = await fixture(["pyproject.toml"]);
    const missing = await runPreflight({ root, cells: [] }, fakePorts({ available: [] }));
    expect(check(missing, "build_tool")?.ok).toBe(false);
    const withUv = await runPreflight({ root, cells: [] }, fakePorts({ available: ["uv"] }));
    expect(check(withUv, "build_tool")?.ok).toBe(true);
    const withPython = await runPreflight({ root, cells: [] }, fakePorts({ available: ["python3"] }));
    expect(check(withPython, "build_tool")?.ok).toBe(true);
  });

  test("node requires the runner matching the lockfile", async () => {
    const root = await fixture(["package.json", "pnpm-lock.yaml"]);
    const withNpm = await runPreflight({ root, cells: [] }, fakePorts({ available: ["npm"] }));
    expect(check(withNpm, "build_tool")?.ok).toBe(false);
    expect(check(withNpm, "build_tool")?.detail).toContain("pnpm");
    const withPnpm = await runPreflight({ root, cells: [] }, fakePorts({ available: ["pnpm"] }));
    expect(check(withPnpm, "build_tool")?.ok).toBe(true);
  });

  test("a generic project does not block on a missing build tool", async () => {
    const root = await fixture([]);
    const checks = await runPreflight({ root, cells: [] }, fakePorts({ available: [] }));
    expect(checks.filter((c) => c.severity === "block" && !c.ok)).toEqual([]);
  });
});

describe("runPreflight dirty tree", () => {
  const DIRTY = { dirty: true, files: ["?? src/new.ts"] };

  test("a dirty tree blocks by default", async () => {
    const root = await fixture(["package.json"]);
    const checks = await runPreflight(
      { root, cells: [] },
      fakePorts({ available: ["bun"], git: DIRTY }),
    );
    const dirty = check(checks, "dirty_tree");
    expect(dirty?.ok).toBe(false);
    expect(dirty?.severity).toBe("block");
  });

  test("allowDirty without a reason still blocks", async () => {
    const root = await fixture(["package.json"]);
    const checks = await runPreflight(
      { root, cells: [], allowDirty: true, dirtyReason: "   " },
      fakePorts({ available: ["bun"], git: DIRTY }),
    );
    const dirty = check(checks, "dirty_tree");
    expect(dirty?.ok).toBe(false);
    expect(dirty?.severity).toBe("block");
  });

  test("allowDirty with a reason downgrades to warn and quotes the reason", async () => {
    const root = await fixture(["package.json"]);
    const checks = await runPreflight(
      { root, cells: [], allowDirty: true, dirtyReason: "hotfix on release/1.2" },
      fakePorts({ available: ["bun"], git: DIRTY }),
    );
    const dirty = check(checks, "dirty_tree");
    expect(dirty?.ok).toBe(true);
    expect(dirty?.severity).toBe("warn");
    expect(dirty?.detail).toContain("hotfix on release/1.2");
  });

  test("a clean tree passes", async () => {
    const root = await fixture(["package.json"]);
    const checks = await runPreflight(
      { root, cells: [] },
      fakePorts({ available: ["bun"], git: { dirty: false, files: [] } }),
    );
    expect(check(checks, "dirty_tree")?.ok).toBe(true);
  });

  test("a non-git root is not treated as dirty", async () => {
    const root = await fixture(["package.json"]);
    const checks = await runPreflight(
      { root, cells: [] },
      fakePorts({ available: ["bun"], git: null }),
    );
    expect(check(checks, "dirty_tree")?.ok).toBe(true);
  });
});

describe("runPreflight referenced files", () => {
  test("a missing work file with a missing parent warns", async () => {
    const root = await fixture(["package.json"]);
    const checks = await runPreflight(
      { root, cells: [workCell("api", ["src/deep/missing.ts"])] },
      fakePorts({ available: ["bun"] }),
    );
    const files = check(checks, "files_present");
    expect(files?.ok).toBe(false);
    expect(files?.severity).toBe("warn");
    expect(files?.detail).toContain("src/deep/missing.ts");
  });

  test("a missing file whose parent directory exists is accepted", async () => {
    const root = await fixture(["package.json", "src/keep.ts"]);
    const checks = await runPreflight(
      { root, cells: [workCell("api", ["src/new.ts"])] },
      fakePorts({ available: ["bun"] }),
    );
    expect(check(checks, "files_present")?.ok).toBe(true);
  });

  test("research and audit cells skip the file check", async () => {
    const root = await fixture(["package.json"]);
    const checks = await runPreflight(
      {
        root,
        cells: [
          workCell("probe", ["nowhere/probe.ts"], "research"),
          workCell("sweep", ["nowhere/sweep.ts"], "audit"),
        ],
      },
      fakePorts({ available: ["bun"] }),
    );
    expect(check(checks, "files_present")).toBeUndefined();
  });

  test("preflight runs no build command", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const ran: string[] = [];
    const ports: PreflightPorts = {
      exists: (path) => existsSync(path),
      which: (command) => {
        ran.push(command);
        return null;
      },
      gitStatus: async () => ({ dirty: false, files: [] }),
    };
    await runPreflight({ root, cells: [workCell("api", [])] }, ports);
    // Only PATH lookups happen; nothing is executed.
    expect(ran).toEqual([]);
  });
});

describe("realPreflightPorts", () => {
  test("reads the file system and a temp git repository", async () => {
    const root = await fixture(["tracked.txt"]);
    const init = Bun.spawnSync(["git", "init", "-q", root]);
    expect(init.exitCode).toBe(0);
    await writeFile(join(root, "new.txt"), "", "utf8");

    const ports = realPreflightPorts();
    expect(ports.exists(join(root, "tracked.txt"))).toBe(true);
    expect(ports.exists(join(root, "nope.txt"))).toBe(false);
    expect(ports.which("sh")).not.toBeNull();

    const status = await ports.gitStatus(root);
    expect(status).not.toBeNull();
    expect(status?.dirty).toBe(true);
    expect(status?.files.length).toBeGreaterThan(0);
  });
});

interface EnvPortsOptions {
  snapshot: EnvironmentSnapshot;
  available?: readonly string[];
  fingerprint?: string;
  onProbe?: () => void;
}

function envPorts(options: EnvPortsOptions): PreflightPorts {
  return {
    ...fakePorts({ available: options.available ?? ["mvn", "gradle", "bun"] }),
    environmentFingerprint: () => options.fingerprint ?? "fp-1",
    probeEnvironment: () => {
      options.onProbe?.();
      return options.snapshot;
    },
  };
}

describe("environment prerequisites", () => {
  test("javaMajor parses vendor version strings", () => {
    expect(javaMajor('openjdk version "21.0.2" 2024-01-16')).toBe(21);
    expect(javaMajor('openjdk version "25" 2025-09-16')).toBe(25);
    expect(javaMajor(null)).toBeNull();
  });

  test("maven with JDK 21 blocks java_version, JDK 25 passes", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const jdk21 = await runPreflight(
      { root, cells: [] },
      envPorts({ snapshot: { javaVersion: 'openjdk version "21.0.2"', mavenToolchain: true } }),
    );
    const blocked = check(jdk21, "java_version");
    expect(blocked?.ok).toBe(false);
    expect(blocked?.severity).toBe("block");
    expect(blocked?.detail).toContain("21");
    expect(blocked?.detail).toContain("25");

    const jdk25 = await runPreflight(
      { root, cells: [] },
      envPorts({ snapshot: { javaVersion: 'openjdk version "25"', mavenToolchain: true } }),
    );
    expect(check(jdk25, "java_version")?.ok).toBe(true);
  });

  test("gradle also enforces JDK 25", async () => {
    const root = await fixture(["build.gradle", "gradlew"]);
    const checks = await runPreflight(
      { root, cells: [] },
      envPorts({ snapshot: { javaVersion: 'openjdk version "17.0.9"' } }),
    );
    expect(check(checks, "java_version")?.ok).toBe(false);
    expect(check(checks, "maven_toolchain")).toBeUndefined();
  });

  test("node profile with JDK 21 stays free of java/maven checks (zero false positives)", async () => {
    const root = await fixture(["package.json", "bun.lock"]);
    const checks = await runPreflight(
      { root, cells: [] },
      envPorts({ snapshot: { javaVersion: 'openjdk version "21.0.2"', mavenToolchain: false } }),
    );
    expect(check(checks, "java_version")).toBeUndefined();
    expect(check(checks, "maven_toolchain")).toBeUndefined();
    expect(checks.filter((c) => c.severity === "block" && !c.ok)).toEqual([]);
  });

  test("maven_toolchain blocks when JDK 25 toolchain is missing", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const checks = await runPreflight(
      { root, cells: [] },
      envPorts({ snapshot: { javaVersion: 'openjdk version "25"', mavenToolchain: false } }),
    );
    expect(check(checks, "maven_toolchain")?.ok).toBe(false);
    expect(check(checks, "maven_toolchain")?.severity).toBe("block");
  });

  test("artifactory 401/403 blocks and redacts secrets from the detail", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const checks = await runPreflight(
      { root, cells: [] },
      envPorts({
        snapshot: {
          javaVersion: 'openjdk version "25"',
          mavenToolchain: true,
          artifactory: {
            ok: false,
            status: 401,
            detail: "X-JFrog-Art-Api: s3cr3t-artifact-token https://user:hunter2@artifactory.example/",
          },
        },
      }),
    );
    const block = check(checks, "artifactory_auth");
    expect(block?.ok).toBe(false);
    expect(block?.severity).toBe("block");
    expect(block?.detail).toContain("401");
    expect(block?.detail).toContain("[REDACTED]");
    expect(block?.detail).not.toContain("s3cr3t-artifact-token");
    expect(block?.detail).not.toContain("hunter2");
  });

  test("MCP connectivity blocks when SonarQube is down", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const checks = await runPreflight(
      { root, cells: [] },
      envPorts({
        snapshot: {
          javaVersion: 'openjdk version "25"',
          mavenToolchain: true,
          mcp: [{ name: "sonarqube", ok: false, detail: "connection refused" }],
        },
      }),
    );
    const block = check(checks, "mcp_connectivity");
    expect(block?.ok).toBe(false);
    expect(block?.severity).toBe("block");
    expect(block?.detail).toContain("sonarqube");
  });

  test("removed external endpoint (410 / ENOTFOUND) blocks", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const checks = await runPreflight(
      { root, cells: [] },
      envPorts({
        snapshot: {
          javaVersion: 'openjdk version "25"',
          mavenToolchain: true,
          endpoints: [
            { name: "datadog", status: 410 },
            { name: "webfetch", error: "ENOTFOUND" },
          ],
        },
      }),
    );
    const block = check(checks, "external_endpoints");
    expect(block?.ok).toBe(false);
    expect(block?.severity).toBe("block");
    expect(block?.detail).toContain("datadog");
    expect(block?.detail).toContain("webfetch");
  });

  test("healthy endpoints pass", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const checks = await runPreflight(
      { root, cells: [] },
      envPorts({
        snapshot: {
          javaVersion: 'openjdk version "25"',
          mavenToolchain: true,
          endpoints: [{ name: "webfetch", status: 200, ok: true }],
        },
      }),
    );
    expect(check(checks, "external_endpoints")?.ok).toBe(true);
  });
});

describe("redact", () => {
  test("masks Artifactory tokens, headers and URL credentials", () => {
    const raw =
      "X-JFrog-Art-Api: abc123secret AKCp1234567890abcdefgh https://bot:superpass@artifactory.example/api token=xyz789";
    const masked = redact(raw);
    expect(masked).not.toContain("abc123secret");
    expect(masked).not.toContain("AKCp1234567890abcdefgh");
    expect(masked).not.toContain("superpass");
    expect(masked).not.toContain("xyz789");
    expect(masked).toContain("[REDACTED]");
  });
});

describe("swarm_start_mission blocks on environment prerequisites", () => {
  test("refuses maven on JDK 21 and serialises the blocking result with next actions", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const events: SessionEvent[] = [];
    const deps: DraftToolDeps = {
      runtime: {
        listAgents: async () => [],
        sessionEvents: (event: SessionEvent) => events.push(event),
      } as unknown as SwarmxRuntime,
      db: {} as DraftToolDeps["db"],
      project: "proj",
      sessionId: "ses-env",
      projectPath: root as DraftToolDeps["projectPath"],
      referenceMode: false,
      ports: envPorts({
        snapshot: {
          javaVersion: 'openjdk version "21.0.2"',
          mavenToolchain: false,
          artifactory: { ok: false, status: 401, detail: "token=leakme" },
        },
      }),
      readText: async () => "",
      now: () => 1_000,
    };
    const built = await buildDraft(deps, {
      task: "Ship it",
      cells: [{ key: "a", title: "A", description: "A", files: [], depends_on: [], kind: "audit" }],
    });
    expect(built.status).toBe("invalid");
    if (built.status === "ready") return;
    expect(built.summary).toContain("java_version");
    const tools = built.next_actions.map((action) => action.tool);
    expect(tools).toEqual(expect.arrayContaining(["swarm_preflight", "swarm_doctor", "swarm_probe"]));
    const serialized = JSON.stringify(built);
    expect(serialized).not.toContain("leakme");
    const roundTripped = JSON.parse(serialized) as Record<string, unknown>;
    expect(roundTripped.status).toBe("invalid");
    expect(Array.isArray(roundTripped.next_actions)).toBe(true);
    expect(JSON.stringify(roundTripped.preflight)).toContain("java_version");
    expect(events).toHaveLength(1);
    expect(events[0]?.code).toBe("environment_blocked");
    expect(JSON.stringify(events[0])).not.toContain("leakme");
    expect(typeof (events[0]?.payload as Record<string, unknown>).next_action).toBe("string");
    expect(((events[0]?.payload as Record<string, unknown>).next_action as string).length).toBeGreaterThan(0);
  });
});

describe("dispatch hooks environment gate", () => {
  const baseStore = { projectID: "proj" } as unknown as LegacyMissionStateStore;
  const fakeWorkUnit = {
    store: { load: async () => ({ missionID: "m-1" }) },
  } as unknown as WorkUnitRuntime;
  const guards = { acquire: async () => true, release: async () => true };

  function rig(root: string, snapshot: EnvironmentSnapshot, events: SessionEvent[], onProbe?: () => void) {
    let clock = 0;
    const runtime = {
      projectPath: root,
      workUnit: fakeWorkUnit,
      sessionEvents: (event: SessionEvent) => events.push(event),
    } as unknown as SwarmxRuntime;
    const hooks = createDispatchHooks(baseStore, runtime, guards, () => undefined, {
      preflightPorts: envPorts({ snapshot, onProbe }),
      now: () => clock,
    });
    return { hooks, advance: (ms: number) => (clock += ms) };
  }

  const event = (id: string) => ({
    tool: "subagent",
    sessionID: "ses-1",
    agent: "swarm/swarm-coordinator",
    id,
    input: { agent: "swarm/swarm-worker" },
    projectID: "proj",
  });

  test("blocks before reservation with environment_blocked, next actions and no secret", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const events: SessionEvent[] = [];
    const { hooks } = rig(
      root,
      {
        javaVersion: 'openjdk version "21.0.2"',
        mavenToolchain: false,
        artifactory: { ok: false, status: 401, detail: "X-JFrog-Art-Api: topsecret" },
      },
      events,
    );
    const error = await hooks.before(event("call-1")).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DispatchGateError);
    const gate = error as DispatchGateError;
    expect(gate.reason as string).toBe("environment_blocked");
    const details = gate.details as Record<string, unknown>;
    expect(typeof details.next_action).toBe("string");
    expect((details.next_action as string).length).toBeGreaterThan(0);
    const tools = (details.next_actions as Array<{ tool: string }>).map((action) => action.tool);
    expect(tools).toEqual(expect.arrayContaining(["swarm_preflight", "swarm_doctor", "swarm_probe"]));
    expect(JSON.stringify(gate.message)).not.toContain("topsecret");
    expect(JSON.stringify(details)).not.toContain("topsecret");
    expect(events).toHaveLength(1);
    expect(events[0]?.code).toBe("environment_blocked");
    expect(JSON.stringify(events[0])).not.toContain("topsecret");
    expect(typeof (events[0]?.payload as Record<string, unknown>).next_action).toBe("string");
  });

  test("caches the environment snapshot for 30s and invalidates on a 401 after-hook", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const events: SessionEvent[] = [];
    let probes = 0;
    const { hooks, advance } = rig(
      root,
      { javaVersion: 'openjdk version "21.0.2"', mavenToolchain: false },
      events,
      () => {
        probes += 1;
      },
    );
    await hooks.before(event("call-1")).catch(() => undefined);
    expect(probes).toBe(1);
    await hooks.before(event("call-2")).catch(() => undefined);
    expect(probes).toBe(1);

    await hooks.after({
      ...event("call-2"),
      status: "error",
      error: new Error("HTTP 401 Unauthorized"),
    });
    await hooks.before(event("call-3")).catch(() => undefined);
    expect(probes).toBe(2);

    advance(31_000);
    await hooks.before(event("call-4")).catch(() => undefined);
    expect(probes).toBe(3);
  });
});

describe("runEnvironmentPreflight", () => {
  test("returns the detected profile and environment checks only", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const result = await runEnvironmentPreflight(
      root,
      envPorts({ snapshot: { javaVersion: 'openjdk version "25"', mavenToolchain: true } }),
    );
    expect(result.profile).toBe("maven");
    expect(result.checks.map((c) => c.name)).toEqual(["java_version", "maven_toolchain"]);
    expect(result.checks.every((c) => c.ok)).toBe(true);
  });

  test("a throwing probeEnvironment is swallowed and yields no environment checks", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const result = await runEnvironmentPreflight(root, {
      ...fakePorts({ available: ["mvn"] }),
      probeEnvironment: () => {
        throw new Error("probe exploded");
      },
    });
    expect(result.profile).toBe("maven");
    expect(result.checks).toEqual([]);
  });

  test("probeEnvironment returning null yields no environment checks", async () => {
    const root = await fixture(["pom.xml", "mvnw"]);
    const result = await runEnvironmentPreflight(root, {
      ...fakePorts({ available: ["mvn"] }),
      probeEnvironment: async () => null,
    });
    expect(result.profile).toBe("maven");
    expect(result.checks).toEqual([]);
  });
});
