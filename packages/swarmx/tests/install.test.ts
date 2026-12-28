import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  install,
  upgrade,
  doctor,
  uninstall,
  resolveAssetsDir,
  resolveTargetDir,
} from "../bin/swarmx";

const dirs: string[] = [];

function tempTarget(stubDeps = true): string {
  const root = mkdtempSync(join(tmpdir(), "swarmx-install-"));
  dirs.push(root);
  const target = join(root, ".opencode");
  if (stubDeps) stubRuntimeDependency(target);
  return target;
}

function stubRuntimeDependency(target: string): void {
  const dir = join(target, "node_modules/@libsql/client");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "@libsql/client", version: "0.0.0", main: "index.js" }),
  );
  writeFileSync(join(dir, "index.js"), "module.exports = {};\n");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("swarmx install", () => {
  test("installs 4 agents, 1 command and 3 skills", async () => {
    const target = tempTarget();
    const result = await install({ target, assetsDir: resolveAssetsDir() });

    expect(result.ok).toBe(true);
    expect(existsSync(join(target, "agents/swarm/swarm-coordinator.md"))).toBe(true);
    expect(existsSync(join(target, "agents/swarm/swarm-planner.md"))).toBe(true);
    expect(existsSync(join(target, "agents/swarm/swarm-researcher.md"))).toBe(true);
    expect(existsSync(join(target, "agents/swarm/swarm-worker.md"))).toBe(true);
    expect(existsSync(join(target, "commands/swarmx.md"))).toBe(true);
    expect(existsSync(join(target, "skills/swarm-coordination/SKILL.md"))).toBe(true);
    expect(existsSync(join(target, "skills/swarm-worker-protocol/SKILL.md"))).toBe(true);
    expect(existsSync(join(target, "skills/swarm-jira-import/SKILL.md"))).toBe(true);

    const manifestPath = join(target, ".swarmx", "manifest.json");
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.version).toBe("0.1.0");
    expect(manifest.assets["agents/swarm/swarm-coordinator.md"]).toMatch(/^sha256-/);
  });

  test("is idempotent", async () => {
    const target = tempTarget();
    await install({ target, assetsDir: resolveAssetsDir() });
    await install({ target, assetsDir: resolveAssetsDir() });
    const doctorResult = await doctor({ target, assetsDir: resolveAssetsDir() });
    expect(doctorResult.ok).toBe(true);
  });

  test("reports an actionable issue and writes nothing when the runtime dependency is missing", async () => {
    const target = tempTarget(false);
    const result = await install({ target, assetsDir: resolveAssetsDir() });
    expect(result.ok).toBe(false);
    expect(result.issues?.[0]).toContain("missing runtime dependency");
    expect(result.issues?.[0]).toContain("bun install");
    expect(existsSync(join(target, "plugins/swarmx.js"))).toBe(false);
    expect(existsSync(join(target, ".swarmx/manifest.json"))).toBe(false);
  });

  test("installDeps runs the target package manager before copying the plugin", async () => {
    const target = tempTarget(false);
    let receivedTarget = "";
    let pluginExistedDuringInstall: boolean | undefined;
    const result = await install({
      target,
      assetsDir: resolveAssetsDir(),
      installDeps: true,
      dependencyInstaller: (installTarget) => {
        receivedTarget = installTarget;
        pluginExistedDuringInstall = existsSync(join(installTarget, "plugins/swarmx.js"));
        stubRuntimeDependency(installTarget);
        return undefined;
      },
    });
    expect(receivedTarget).toBe(target);
    expect(pluginExistedDuringInstall).toBe(false);
    expect(result.ok).toBe(true);
    expect(result.issues).toBeUndefined();
    expect(existsSync(join(target, "plugins/swarmx.js"))).toBe(true);
  });

  test("installDeps reports the package manager failure detail", async () => {
    const target = tempTarget(false);
    const result = await install({
      target,
      assetsDir: resolveAssetsDir(),
      installDeps: true,
      dependencyInstaller: () => "network unavailable",
    });
    expect(result.ok).toBe(false);
    expect(result.issues?.[0]).toContain("bun install failed: network unavailable");
    expect(existsSync(join(target, "plugins/swarmx.js"))).toBe(false);
  });
});

describe("swarmx upgrade", () => {
  test("updates only changed assets", async () => {
    const target = tempTarget();
    await install({ target, assetsDir: resolveAssetsDir() });

    // tamper with one file
    const file = join(target, "agents/swarm/swarm-worker.md");
    writeFileSync(file, "tampered content");

    const result = await upgrade({ target, assetsDir: resolveAssetsDir() });
    expect(result.ok).toBe(true);
    expect(result.updated).toContain("agents/swarm/swarm-worker.md");
    expect(readFileSync(file, "utf8")).not.toBe("tampered content");

    const doctorResult = await doctor({ target, assetsDir: resolveAssetsDir() });
    expect(doctorResult.ok).toBe(true);
  });

  test("reports the actionable dependency fix without touching the existing install", async () => {
    const target = tempTarget();
    await install({ target, assetsDir: resolveAssetsDir() });
    const pluginBefore = readFileSync(join(target, "plugins/swarmx.js"));
    const asset = join(target, "agents/swarm/swarm-worker.md");
    const assetBefore = readFileSync(asset);
    rmSync(join(target, "node_modules"), { recursive: true, force: true });
    writeFileSync(join(target, "bun.lock"), "{}\n");

    const result = await upgrade({ target, assetsDir: resolveAssetsDir() });
    expect(result.ok).toBe(false);
    expect(result.issues?.[0]).toContain("cd ");
    expect(result.issues?.[0]).toContain("bun install --frozen-lockfile");
    expect(readFileSync(join(target, "plugins/swarmx.js"))).toEqual(pluginBefore);
    expect(readFileSync(asset)).toEqual(assetBefore);
  });
});

describe("swarmx upgrade pruning", () => {
  function tempAssets(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "swarmx-assets-"));
    dirs.push(root);
    for (const [rel, content] of Object.entries(files)) {
      const dest = join(root, rel);
      mkdirSync(join(dest, ".."), { recursive: true });
      writeFileSync(dest, content);
    }
    return root;
  }

  function manifestAt(target: string): { assets: Record<string, string> } {
    return JSON.parse(readFileSync(join(target, ".swarmx", "manifest.json"), "utf8"));
  }

  test("deletes removed and unmodified assets and drops their manifest entries", async () => {
    const assets = tempAssets({
      "agents/swarm/a.md": "agent a\n",
      "agents/swarm/b.md": "agent b\n",
    });
    const target = tempTarget();
    await install({ target, assetsDir: assets });

    rmSync(join(assets, "agents/swarm/b.md"));
    const result = await upgrade({ target, assetsDir: assets });

    expect(result.ok).toBe(true);
    expect(result.removed).toContain("agents/swarm/b.md");
    expect(existsSync(join(target, "agents/swarm/b.md"))).toBe(false);
    expect(manifestAt(target).assets["agents/swarm/b.md"]).toBeUndefined();
    expect(existsSync(join(target, "agents/swarm/a.md"))).toBe(true);
  });

  test("keeps and reports a removed asset whose on-disk hash no longer matches", async () => {
    const assets = tempAssets({
      "agents/swarm/a.md": "agent a\n",
      "agents/swarm/b.md": "agent b\n",
    });
    const target = tempTarget();
    await install({ target, assetsDir: assets });

    const local = join(target, "agents/swarm/b.md");
    writeFileSync(local, "user edited this\n");
    rmSync(join(assets, "agents/swarm/b.md"));
    const result = await upgrade({ target, assetsDir: assets });

    expect(result.ok).toBe(true);
    expect(result.kept).toContain("agents/swarm/b.md");
    expect(result.removed ?? []).not.toContain("agents/swarm/b.md");
    expect(existsSync(local)).toBe(true);
    expect(readFileSync(local, "utf8")).toBe("user edited this\n");
  });

  test("drops manifest entries for removed assets that are already missing", async () => {
    const assets = tempAssets({ "agents/swarm/b.md": "agent b\n" });
    const target = tempTarget();
    await install({ target, assetsDir: assets });

    rmSync(join(target, "agents/swarm/b.md"));
    rmSync(join(assets, "agents/swarm/b.md"));
    const result = await upgrade({ target, assetsDir: assets });

    expect(result.ok).toBe(true);
    expect(result.removed ?? []).not.toContain("agents/swarm/b.md");
    expect(manifestAt(target).assets["agents/swarm/b.md"]).toBeUndefined();
  });

  test("never touches files outside the manifest", async () => {
    const assets = tempAssets({ "agents/swarm/a.md": "agent a\n" });
    const target = tempTarget();
    await install({ target, assetsDir: assets });

    const userFile = join(target, "agents/my-own.md");
    writeFileSync(userFile, "mine\n");
    const result = await upgrade({ target, assetsDir: assets });

    expect(result.ok).toBe(true);
    expect(existsSync(userFile)).toBe(true);
    expect(readFileSync(userFile, "utf8")).toBe("mine\n");
  });

  test("removes an emptied skills/<name>/ directory", async () => {
    const assets = tempAssets({
      "skills/demo/SKILL.md": "skill\n",
      "skills/demo/references/notes.md": "notes\n",
    });
    const target = tempTarget();
    await install({ target, assetsDir: assets });

    rmSync(join(assets, "skills/demo"), { recursive: true, force: true });
    const result = await upgrade({ target, assetsDir: assets });

    expect(result.ok).toBe(true);
    expect(result.removed).toEqual([
      "skills/demo/SKILL.md",
      "skills/demo/references/notes.md",
    ]);
    expect(existsSync(join(target, "skills/demo"))).toBe(false);
  });
});

describe("swarmx doctor", () => {
  test("detects missing asset", async () => {
    const target = tempTarget();
    await install({ target, assetsDir: resolveAssetsDir() });
    rmSync(join(target, "commands/swarmx.md"), { force: true });
    const result = await doctor({ target, assetsDir: resolveAssetsDir() });
    expect(result.ok).toBe(false);
    expect(result.issues?.some((i) => i.includes("missing asset"))).toBe(true);
  });

  test("detects hash divergence", async () => {
    const target = tempTarget();
    await install({ target, assetsDir: resolveAssetsDir() });
    writeFileSync(join(target, "commands/swarmx.md"), "changed");
    const result = await doctor({ target, assetsDir: resolveAssetsDir() });
    expect(result.ok).toBe(false);
    expect(result.issues?.some((i) => i.includes("modified") || i.includes("outdated"))).toBe(true);
  });

  test("reports a missing runtime dependency with the exact remediation command", async () => {
    const target = tempTarget();
    await install({ target, assetsDir: resolveAssetsDir() });
    rmSync(join(target, "node_modules"), { recursive: true, force: true });
    writeFileSync(join(target, "bun.lock"), "{}\n");
    const result = await doctor({ target, assetsDir: resolveAssetsDir() });
    expect(result.ok).toBe(false);
    const issue = result.issues?.find((i) => i.includes("missing runtime dependency"));
    expect(issue).toBeDefined();
    expect(issue).toContain(`cd ${JSON.stringify(target)} && bun install --frozen-lockfile`);
  });

  test("reports duplicate ponytail.js/rtk.ts plugin files and obsolete config without deleting them", async () => {
    const target = tempTarget();
    await install({ target, assetsDir: resolveAssetsDir() });
    mkdirSync(join(target, "plugins"), { recursive: true });
    writeFileSync(join(target, "plugins/ponytail.js"), "// ponytail\n");
    writeFileSync(join(target, "plugins/rtk.ts"), "// rtk\n");
    writeFileSync(
      join(target, "opencode.json"),
      JSON.stringify({ permissions: [{ action: "*", resource: "*", effect: "allow" }], plugins: ["@dietrichgebert/ponytail"] }),
    );
    const result = await doctor({ target, assetsDir: resolveAssetsDir() });
    expect(result.ok).toBe(false);
    expect(result.issues?.some((issue) => issue.includes("plugins/ponytail.js"))).toBe(true);
    expect(result.issues?.some((issue) => issue.includes("plugins/rtk.ts"))).toBe(true);
    expect(result.issues?.some((issue) => issue.includes("obsolete config"))).toBe(false);
    expect(existsSync(join(target, "plugins/ponytail.js"))).toBe(true);
    expect(existsSync(join(target, "plugins/rtk.ts"))).toBe(true);
  });

  test("flags the deprecated permission key but not the current permissions ruleset", async () => {
    const target = tempTarget();
    await install({ target, assetsDir: resolveAssetsDir() });
    writeFileSync(
      join(target, "opencode.json"),
      JSON.stringify({ permissions: [{ action: "*", resource: "*", effect: "allow" }], plugins: ["@dietrichgebert/ponytail"] }),
    );
    const current = await doctor({ target, assetsDir: resolveAssetsDir() });
    expect(current.issues?.some((issue) => issue.includes("permission"))).toBe(false);

    writeFileSync(join(target, "opencode.json"), JSON.stringify({ permission: { "*": "allow" } }));
    const deprecated = await doctor({ target, assetsDir: resolveAssetsDir() });
    expect(deprecated.issues?.some((issue) => issue.includes('deprecated "permission"'))).toBe(true);
  });

  test("reports invalid opencode.json and local .js/.ts plugins", async () => {
    const target = tempTarget();
    await install({ target, assetsDir: resolveAssetsDir() });
    writeFileSync(join(target, "opencode.json"), "{not json");
    const invalid = await doctor({ target, assetsDir: resolveAssetsDir() });
    expect(invalid.ok).toBe(false);
    expect(invalid.issues?.some((issue) => issue.includes("not valid JSON"))).toBe(true);
    expect(invalid.issues?.some((issue) => issue.includes("duplicate plugin"))).toBe(false);

    writeFileSync(
      join(target, "opencode.json"),
      JSON.stringify({ plugins: ["plugins/local.js"] }),
    );
    const local = await doctor({ target, assetsDir: resolveAssetsDir() });
    expect(local.ok).toBe(false);
    expect(
      local.issues?.some((issue) => issue.includes('"plugins" lists local .js/.ts files')),
    ).toBe(true);
  });

  test("reports same-stem duplicate plugin files", async () => {
    const target = tempTarget();
    await install({ target, assetsDir: resolveAssetsDir() });
    writeFileSync(join(target, "plugins/custom.js"), "// custom\n");
    writeFileSync(join(target, "plugins/custom.ts"), "// custom\n");
    const result = await doctor({ target, assetsDir: resolveAssetsDir() });
    expect(result.ok).toBe(false);
    expect(result.issues?.some((issue) => issue.includes("plugins/custom.js"))).toBe(true);
    expect(result.issues?.some((issue) => issue.includes("plugins/custom.ts"))).toBe(true);
  });

  test("flags bun missing from PATH with an actionable message", async () => {
    const target = tempTarget(false);
    const previousPath = process.env.PATH;
    process.env.PATH = "";
    try {
      const result = await install({ target, assetsDir: resolveAssetsDir() });
      expect(result.ok).toBe(false);
      expect(result.issues?.[0]).toContain("bun");
      expect(result.issues?.[0]).toContain("PATH");
    } finally {
      process.env.PATH = previousPath;
    }
  });
});

describe("swarmx uninstall", () => {
  test("removes only managed assets", async () => {
    const target = tempTarget();
    await install({ target, assetsDir: resolveAssetsDir() });

    const unmanaged = join(target, "skills/swarm-worker-protocol/UNMANAGED.md");
    mkdirSync(join(target, "skills/swarm-worker-protocol"), { recursive: true });
    writeFileSync(unmanaged, "keep me");

    await uninstall({ target, assetsDir: resolveAssetsDir() });

    expect(existsSync(join(target, "agents/swarm/swarm-coordinator.md"))).toBe(false);
    expect(existsSync(join(target, "commands/swarmx.md"))).toBe(false);
    expect(existsSync(join(target, "skills/swarm-worker-protocol/SKILL.md"))).toBe(false);
    expect(existsSync(unmanaged)).toBe(true);
    expect(existsSync(join(target, ".swarmx", "manifest.json"))).toBe(false);
  });
});