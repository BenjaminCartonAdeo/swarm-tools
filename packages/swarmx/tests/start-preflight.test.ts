import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  detectProfile,
  realPreflightPorts,
  runPreflight,
  type PreflightCheck,
  type PreflightPorts,
  type Profile,
} from "../src/start/preflight";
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
