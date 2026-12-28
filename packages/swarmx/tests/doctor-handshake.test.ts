import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assessVersionHandshake,
  collectWorkspaceVersions,
  runDoctor,
  runProbe,
  type DoctorReport,
  type DoctorVersionSet,
} from "../src/tools/inspect";
import { catalogToolNames, findToolSpec, registerTools } from "../src/catalog";
import { createFakeContext } from "./helpers";
import type { SwarmxRuntime, ToolContextLike } from "../src/types";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "swarmx-doctor-"));
  dirs.push(root);
  return root;
}

function writePackage(root: string, dir: string, name: string, version: string): void {
  const target = join(root, "packages", dir);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "package.json"), JSON.stringify({ name, version }));
}

function writeManifest(target: string, version: string): void {
  mkdirSync(join(target, ".swarmx"), { recursive: true });
  writeFileSync(join(target, ".swarmx", "manifest.json"), JSON.stringify({ version, assets: {} }));
}

function fakeRuntime(root: string, cliVersion: () => Promise<string> = async () => "0.63.2"): SwarmxRuntime {
  return {
    projectPath: root,
    runTool: async () => ({}),
    version: cliVersion,
  } as unknown as SwarmxRuntime;
}

/** Full recursive snapshot (path -> content) used to prove the doctor writes nothing. */
function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files[full.slice(root.length)] = readFileSync(full, "utf8");
    }
  };
  walk(root);
  return files;
}

describe("assessVersionHandshake", () => {
  test("reports no drift when plugin, CLI, installed assets and swarm-mail agree", () => {
    const report = assessVersionHandshake({
      plugin: "1.2.3",
      cli: "0.63.2",
      cliPackage: "0.63.2",
      installed: "1.2.3",
      swarmMailDeclared: "1.11.2",
      swarmMailResolved: "1.11.2",
    });

    expect(report.ok).toBe(true);
    expect(report.drift).toEqual([]);
    expect(report.unknown).toEqual([]);
    expect(report.nextSteps).toEqual([]);
  });

  test("flags CLI/plugin drift with an upgrade next step", () => {
    const report = assessVersionHandshake({
      plugin: "1.2.3",
      cli: "0.63.1",
      cliPackage: "0.63.2",
      installed: "1.2.3",
      swarmMailDeclared: "1.11.2",
      swarmMailResolved: "1.11.2",
    });

    expect(report.ok).toBe(false);
    expect(report.drift.map((entry) => entry.component)).toEqual(["cli"]);
    expect(report.drift[0]).toMatchObject({ expected: "0.63.2", found: "0.63.1" });
    expect(report.nextSteps.join("\n")).toContain("swarmx upgrade");
  });

  test("flags installed assets drift against the plugin package", () => {
    const report = assessVersionHandshake({
      plugin: "1.2.3",
      cli: "0.63.2",
      cliPackage: "0.63.2",
      installed: "0.0.7",
      swarmMailDeclared: "1.11.2",
      swarmMailResolved: "1.11.2",
    });

    expect(report.ok).toBe(false);
    expect(report.drift.map((entry) => entry.component)).toEqual(["installed-assets"]);
    expect(report.drift[0]).toMatchObject({ expected: "1.2.3", found: "0.0.7" });
  });

  test("flags swarm-mail runtime drift with a DB schema hint", () => {
    const report = assessVersionHandshake({
      plugin: "1.2.3",
      cli: "0.63.2",
      cliPackage: "0.63.2",
      installed: "1.2.3",
      swarmMailDeclared: "2.0.0",
      swarmMailResolved: "1.9.0",
    });

    expect(report.ok).toBe(false);
    expect(report.drift.map((entry) => entry.component)).toEqual(["swarm-mail"]);
    expect(report.nextSteps.join("\n")).toMatch(/DB schema|reason strings/i);
  });

  test("missing versions are unknown, never drift", () => {
    const report = assessVersionHandshake({ plugin: "1.2.3" });

    expect(report.ok).toBe(true);
    expect(report.drift).toEqual([]);
    expect(report.unknown).toEqual(["cli", "installed-assets", "swarm-mail"]);
  });
});

describe("collectWorkspaceVersions", () => {
  test("reads root and workspace package versions, ignoring malformed manifests", () => {
    const root = tempRoot();
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "root", version: "0.0.0" }));
    writePackage(root, "swarmx", "@benjamin/swarmx", "1.2.3");
    writePackage(root, "swarm-mail", "swarm-mail", "1.11.2");
    const broken = join(root, "packages", "broken");
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, "package.json"), "{not json");

    expect(collectWorkspaceVersions(root)).toEqual({
      root: "0.0.0",
      "@benjamin/swarmx": "1.2.3",
      "swarm-mail": "1.11.2",
    });
  });
});

describe("runDoctor", () => {
  test("collects versions from the workspace, the CLI and the installed manifest", async () => {
    const root = tempRoot();
    writePackage(root, "swarmx", "swarmx", "1.2.3");
    writePackage(root, "swarm-mail", "swarm-mail", "1.11.2");
    writePackage(root, "opencode-swarm-plugin", "opencode-swarm-plugin", "0.63.2");
    const target = join(root, "installed");
    writeManifest(target, "0.0.7");

    const result = await runDoctor(fakeRuntime(root), {
      target,
      runtime_versions: { "swarm-mail": "1.11.2" },
    });
    const output = result.output as DoctorReport & { versions: DoctorVersionSet };

    expect(output.versions.plugin).toBe("1.2.3");
    expect(output.versions.cli).toBe("0.63.2");
    expect(output.versions.cliPackage).toBe("0.63.2");
    expect(output.versions.installed).toBe("0.0.7");
    expect(output.versions.swarmMailDeclared).toBe("1.11.2");
    expect(output.versions.swarmMailResolved).toBe("1.11.2");
    expect(output.drift.map((entry) => entry.component)).toEqual(["installed-assets"]);
    expect(result.content).toContain("DRIFT installed-assets");
    expect(result.content).toContain("NEXT:");
  });

  test("is read-only: the target tree is byte-identical after the run", async () => {
    const root = tempRoot();
    writePackage(root, "swarmx", "swarmx", "1.2.3");
    const target = join(root, "installed");
    writeManifest(target, "1.2.3");
    const before = snapshot(root);

    await runDoctor(fakeRuntime(root), { target, runtime_versions: { "swarm-mail": "1.11.2" } });

    expect(snapshot(root)).toEqual(before);
  });

  test("reports unknown sections when the CLI and the manifest are unavailable", async () => {
    const root = tempRoot();
    writePackage(root, "swarmx", "swarmx", "1.2.3");
    const runtime = {
      projectPath: root,
      runTool: async () => ({}),
    } as unknown as SwarmxRuntime;

    const result = await runDoctor(runtime);
    const output = result.output as DoctorReport;

    expect(output.ok).toBe(true);
    expect(output.unknown).toEqual(["cli", "installed-assets", "swarm-mail"]);
  });

  test("redacts secrets from doctor output", async () => {
    const root = tempRoot();
    writePackage(root, "swarmx", "swarmx", "1.2.3");
    const runtime = fakeRuntime(root, async () => "0.63.2 token=supersecret");
    const result = await runDoctor(runtime, { runtime_versions: { "swarm-mail": "1.11.2" } });
    expect(result.content).not.toContain("supersecret");
    expect(result.content).toContain("[REDACTED]");
  });

  test("runProbe redacts secrets from stdout and stderr", async () => {
    const root = tempRoot();
    const result = await runProbe(fakeRuntime(root), {
      command: "printf 'token=supersecret\\nBearer abcdef123\\n'",
    });
    const text = `${result.content} ${JSON.stringify(result.output)}`;
    expect(text).not.toContain("supersecret");
    expect(text).not.toContain("abcdef123");
    expect(text).toContain("[REDACTED]");
  });

  test("a failing `swarm --version` is unknown, not a thrown error", async () => {
    const root = tempRoot();
    writePackage(root, "swarmx", "swarmx", "1.2.3");
    const runtime = fakeRuntime(root, async () => {
      throw new Error("swarm binary missing");
    });

    const result = await runDoctor(runtime, { runtime_versions: { "swarm-mail": "1.11.2" } });
    const output = result.output as DoctorReport;

    expect(output.unknown).toContain("cli");
    expect(output.drift).toEqual([]);
  });
});

describe("swarm_doctor registration", () => {
  test("is listed in the tool catalogue", () => {
    expect(findToolSpec("swarm_doctor")).toBeDefined();
    expect(catalogToolNames()).toContain("swarm_doctor");
  });

  test("is callable through the registered plugin tool surface", async () => {
    const root = tempRoot();
    writePackage(root, "swarmx", "swarmx", "1.2.3");
    const ctx = createFakeContext({ projectPath: root });

    await registerTools(
      ctx as unknown as ToolContextLike,
      fakeRuntime(root),
    );
    const transform = ctx.captures.toolTransforms[0];
    expect(transform).toBeDefined();
    const editor = ctx.createEditor();
    transform?.(editor);

    const tool = editor.get("swarm_doctor");
    expect(tool).toBeDefined();
    const result = await tool?.execute(
      { runtime_versions: { "swarm-mail": "1.11.2" } },
      { sessionID: "ses-doctor", agent: "build", messageID: "msg-doctor", id: "call-doctor" },
    );
    const output = result?.output as DoctorReport & { versions: DoctorVersionSet };

    expect(output.ok).toBe(true);
    expect(output.versions.plugin).toBe("1.2.3");
    expect(output.versions.swarmMailResolved).toBe("1.11.2");
    expect(result?.content).toContain("plugin: 1.2.3");
  });
});
