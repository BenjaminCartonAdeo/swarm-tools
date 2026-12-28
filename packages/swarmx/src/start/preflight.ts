/**
 * Profile-aware, read-only preflight for `swarm_start_mission` (Task 18).
 *
 * Nothing here runs a build, a test or a formatter: the checks only look at the
 * file system, PATH, `git status --porcelain` and optional read-only environment
 * probes. A check that reports `severity: "block"` with `ok: false` must stop
 * mission creation; `"warn"` checks are advisory.
 *
 * Environment prerequisites (JDK 25, Maven toolchain, Artifactory auth, MCP
 * connectivity, external endpoints) are only evaluated when the injected ports
 * expose `probeEnvironment`; JDK and Maven checks are limited to the maven and
 * gradle profiles so node/python/go projects never see them.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { redact } from "../cli/redact.js";
import type { CellSpec } from "./types.js";

export type Profile = "maven" | "gradle" | "node" | "python" | "go" | "generic";

export interface PreflightCheck {
  name: string;
  ok: boolean;
  severity: "block" | "warn";
  detail: string;
}

/** Raw environment observations; every field is optional so partial probes work. */
export interface EnvironmentSnapshot {
  /** Raw JDK version output (`openjdk version "21.0.2"`) or `null` when missing. */
  javaVersion?: string | null;
  /** Whether a JDK 25 Maven toolchain is configured. */
  mavenToolchain?: boolean | null;
  /** Artifactory auth probe; `null`/absent = not configured. */
  artifactory?: { ok: boolean; status?: number; detail?: string } | null;
  /** MCP servers (e.g. SonarQube); empty/absent = nothing to check. */
  mcp?: readonly { name: string; ok: boolean; detail?: string }[];
  /** External endpoints; empty/absent = nothing to check. */
  endpoints?: readonly { name: string; url?: string; ok?: boolean; status?: number; error?: string }[];
}

export interface PreflightPorts {
  exists(path: string): boolean;
  which(command: string): string | null;
  gitStatus(root: string): Promise<{ dirty: boolean; files: string[] } | null>;
  /** Optional read-only environment snapshot; absent = environment checks skipped. */
  probeEnvironment?: (root: string) => Promise<EnvironmentSnapshot | null> | EnvironmentSnapshot | null;
  /** Cheap fingerprint of the relevant env vars, used for the dispatch cache key. */
  environmentFingerprint?: () => string;
}

const MAVEN_MARKERS = ["pom.xml"];
const GRADLE_MARKERS = [
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
];
const GO_MARKERS = ["go.mod"];
const PYTHON_MARKERS = ["pyproject.toml", "requirements.txt", "setup.py"];
const NODE_MARKERS = ["package.json"];

/** Lockfile → runner. First match in this order wins. */
const NODE_RUNNERS: readonly (readonly [string, string])[] = [
  ["bun.lockb", "bun"],
  ["bun.lock", "bun"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
];
const NODE_FALLBACK_RUNNERS = ["bun", "npm", "pnpm", "yarn"];

const REQUIRED_JAVA_MAJOR = 25;

/** Next tools that diagnose an environment block; never a skip flag. */
const ENVIRONMENT_TOOLS = ["swarm_preflight", "swarm_doctor", "swarm_probe"] as const;

export function environmentNextActions(): { tool: string; why: string }[] {
  return ENVIRONMENT_TOOLS.map((tool) => ({
    tool,
    why:
      tool === "swarm_preflight"
        ? "Re-run the read-only environment preflight after fixing the prerequisite."
        : tool === "swarm_doctor"
          ? "Check the host/plugin/CLI environment handshake."
          : "Probe the failing prerequisite (read-only command, no credentials injected).",
  }));
}

export function environmentNextActionText(blockedNames: readonly string[]): string {
  const names = blockedNames.length > 0 ? blockedNames.join(", ") : "environment";
  return `Fix the blocked prerequisite (${names}), then re-run swarm_preflight before dispatching again.`;
}

export function detectProfile(
  root: string,
  ports: Pick<PreflightPorts, "exists">,
): Profile {
  const has = (markers: readonly string[]): boolean =>
    markers.some((marker) => ports.exists(join(root, marker)));

  if (has(MAVEN_MARKERS)) return "maven";
  if (has(GRADLE_MARKERS)) return "gradle";
  if (has(GO_MARKERS)) return "go";
  if (has(PYTHON_MARKERS)) return "python";
  if (has(NODE_MARKERS)) return "node";
  return "generic";
}

/** Extracts the JDK major from `java -version` output (`21.0.2` → 21). */
export function javaMajor(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw.trim() === "") return null;
  const match = raw.match(/version\s+"?(\d+)/i) ?? raw.match(/\b(?:jdk|java)?\s*(\d+)\b/i);
  if (match === null) return null;
  return Number(match[1]);
}

function buildToolCheck(
  profile: Profile,
  root: string,
  ports: PreflightPorts,
): PreflightCheck | undefined {
  switch (profile) {
    case "maven": {
      if (ports.exists(join(root, "mvnw"))) {
        return { name: "build_tool", ok: true, severity: "block", detail: "./mvnw is present" };
      }
      if (ports.which("mvn") !== null) {
        return { name: "build_tool", ok: true, severity: "block", detail: "mvn is on PATH" };
      }
      return {
        name: "build_tool",
        ok: false,
        severity: "block",
        detail: "neither ./mvnw nor mvn is available",
      };
    }
    case "gradle": {
      if (ports.exists(join(root, "gradlew"))) {
        return { name: "build_tool", ok: true, severity: "block", detail: "./gradlew is present" };
      }
      if (ports.which("gradle") !== null) {
        return { name: "build_tool", ok: true, severity: "block", detail: "gradle is on PATH" };
      }
      return {
        name: "build_tool",
        ok: false,
        severity: "block",
        detail: "neither ./gradlew nor gradle is available",
      };
    }
    case "go": {
      if (ports.which("go") !== null) {
        return { name: "build_tool", ok: true, severity: "block", detail: "go is on PATH" };
      }
      return { name: "build_tool", ok: false, severity: "block", detail: "go is not on PATH" };
    }
    case "python": {
      if (ports.which("uv") !== null) {
        return { name: "build_tool", ok: true, severity: "block", detail: "uv is on PATH" };
      }
      if (ports.which("python3") !== null) {
        return { name: "build_tool", ok: true, severity: "block", detail: "python3 is on PATH" };
      }
      return {
        name: "build_tool",
        ok: false,
        severity: "block",
        detail: "neither uv nor python3 is available",
      };
    }
    case "node": {
      const lockfile = NODE_RUNNERS.find(([file]) => ports.exists(join(root, file)));
      if (lockfile !== undefined) {
        const [file, runner] = lockfile;
        if (ports.which(runner) !== null) {
          return {
            name: "build_tool",
            ok: true,
            severity: "block",
            detail: `${runner} is on PATH (${file})`,
          };
        }
        return {
          name: "build_tool",
          ok: false,
          severity: "block",
          detail: `${file} selects ${runner}, which is not on PATH`,
        };
      }
      const fallback = NODE_FALLBACK_RUNNERS.find((runner) => ports.which(runner) !== null);
      if (fallback !== undefined) {
        return {
          name: "build_tool",
          ok: true,
          severity: "block",
          detail: `no lockfile; using ${fallback} from PATH`,
        };
      }
      return {
        name: "build_tool",
        ok: false,
        severity: "block",
        detail: `package.json without a lockfile; none of ${NODE_FALLBACK_RUNNERS.join(", ")} is on PATH`,
      };
    }
    case "generic":
      return {
        name: "build_tool",
        ok: true,
        severity: "warn",
        detail: "generic profile: no build tool expected",
      };
  }
}

function environmentChecks(
  profile: Profile,
  snapshot: EnvironmentSnapshot,
): PreflightCheck[] {
  const checks: PreflightCheck[] = [];

  if (profile === "maven" || profile === "gradle") {
    const major = javaMajor(snapshot.javaVersion);
    const ok = major === REQUIRED_JAVA_MAJOR;
    checks.push({
      name: "java_version",
      ok,
      severity: "block",
      detail: redact(
        ok
          ? `JDK ${major} detected for the ${profile} profile`
          : `JDK ${major ?? "unknown"} detected for the ${profile} profile; JDK ${REQUIRED_JAVA_MAJOR} is required`,
      ),
    });

    if (profile === "maven" && snapshot.mavenToolchain !== undefined && snapshot.mavenToolchain !== null) {
      checks.push({
        name: "maven_toolchain",
        ok: snapshot.mavenToolchain,
        severity: "block",
        detail: redact(
          snapshot.mavenToolchain
            ? `Maven toolchain for JDK ${REQUIRED_JAVA_MAJOR} is configured`
            : `no Maven toolchain for JDK ${REQUIRED_JAVA_MAJOR} is configured`,
        ),
      });
    }
  }

  if (snapshot.artifactory !== undefined && snapshot.artifactory !== null) {
    const { ok, status, detail } = snapshot.artifactory;
    checks.push({
      name: "artifactory_auth",
      ok,
      severity: "block",
      detail: redact(
        ok
          ? "Artifactory authentication succeeded"
          : `Artifactory authentication failed${status === undefined ? "" : ` (HTTP ${status})`}${detail === undefined ? "" : `: ${detail}`}`,
      ),
    });
  }

  if (snapshot.mcp !== undefined && snapshot.mcp.length > 0) {
    const down = snapshot.mcp.filter((server) => !server.ok);
    checks.push({
      name: "mcp_connectivity",
      ok: down.length === 0,
      severity: "block",
      detail: redact(
        down.length === 0
          ? `MCP reachable: ${snapshot.mcp.map((server) => server.name).join(", ")}`
          : `MCP unavailable: ${down
              .map((server) => `${server.name}${server.detail === undefined ? "" : ` (${server.detail})`}`)
              .join(", ")}`,
      ),
    });
  }

  if (snapshot.endpoints !== undefined && snapshot.endpoints.length > 0) {
    const broken = snapshot.endpoints.filter((endpoint) => {
      if (endpoint.ok === false) return true;
      if (endpoint.status === 404 || endpoint.status === 410) return true;
      if (endpoint.error !== undefined && /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|fetch failed|network/i.test(endpoint.error)) {
        return true;
      }
      return endpoint.ok === undefined && endpoint.status === undefined;
    });
    checks.push({
      name: "external_endpoints",
      ok: broken.length === 0,
      severity: "block",
      detail: redact(
        broken.length === 0
          ? `external endpoints reachable: ${snapshot.endpoints.map((endpoint) => endpoint.name).join(", ")}`
          : `external endpoints unavailable: ${broken
              .map((endpoint) => {
                const state = endpoint.status !== undefined ? `HTTP ${endpoint.status}` : endpoint.error ?? "unreachable";
                return `${endpoint.name} (${state})`;
              })
              .join(", ")}`,
      ),
    });
  }

  return checks;
}

/**
 * Runs only the environment prerequisite checks for one root (no git/build
 * checks). Used by the dispatch gate and available to `swarm_preflight`.
 */
export async function runEnvironmentPreflight(
  root: string,
  ports: PreflightPorts,
): Promise<{ profile: Profile; checks: PreflightCheck[] }> {
  const profile = detectProfile(root, ports);
  if (ports.probeEnvironment === undefined) return { profile, checks: [] };
  let snapshot: EnvironmentSnapshot | null;
  try {
    snapshot = await ports.probeEnvironment(root);
  } catch {
    snapshot = null;
  }
  if (snapshot === null || snapshot === undefined) return { profile, checks: [] };
  return { profile, checks: environmentChecks(profile, snapshot) };
}

async function dirtyTreeCheck(
  root: string,
  input: { allowDirty?: boolean; dirtyReason?: string },
  ports: PreflightPorts,
): Promise<PreflightCheck> {
  const status = await ports.gitStatus(root);
  if (status === null) {
    return {
      name: "dirty_tree",
      ok: true,
      severity: "warn",
      detail: "not a git repository: dirty-tree check skipped",
    };
  }
  if (!status.dirty) {
    return { name: "dirty_tree", ok: true, severity: "block", detail: "git work tree is clean" };
  }

  const reason = input.dirtyReason?.trim() ?? "";
  const listed = status.files.slice(0, 5).join(", ");
  const suffix = status.files.length > 5 ? `, … (${status.files.length} total)` : "";
  if (input.allowDirty === true && reason !== "") {
    return {
      name: "dirty_tree",
      ok: true,
      severity: "warn",
      detail: `dirty work tree allowed: "${reason}" (${listed}${suffix})`,
    };
  }
  return {
    name: "dirty_tree",
    ok: false,
    severity: "block",
    detail: `work tree is dirty (${listed}${suffix}); commit or pass allow_dirty with a non-empty dirty_reason`,
  };
}

function referencedFilesCheck(
  root: string,
  cells: readonly CellSpec[],
  ports: PreflightPorts,
): PreflightCheck | undefined {
  const files = new Set<string>();
  for (const cell of cells) {
    if (cell.kind !== "work") continue;
    for (const file of cell.files) {
      if (file.trim() !== "") files.add(file);
    }
  }
  if (files.size === 0) return undefined;

  const missing = [...files].filter((file) => {
    if (ports.exists(join(root, file))) return false;
    return !ports.exists(dirname(join(root, file)));
  });
  if (missing.length === 0) {
    return {
      name: "files_present",
      ok: true,
      severity: "warn",
      detail: "every referenced file or its parent directory exists",
    };
  }
  return {
    name: "files_present",
    ok: false,
    severity: "warn",
    detail: `neither these files nor their parent directories exist: ${missing.join(", ")}`,
  };
}

export async function runPreflight(
  input: {
    root: string;
    cells: readonly CellSpec[];
    allowDirty?: boolean;
    dirtyReason?: string;
  },
  ports: PreflightPorts,
): Promise<PreflightCheck[]> {
  const profile = detectProfile(input.root, ports);
  const checks: PreflightCheck[] = [];

  const buildTool = buildToolCheck(profile, input.root, ports);
  if (buildTool !== undefined) checks.push(buildTool);

  const environment = await runEnvironmentPreflight(input.root, ports);
  checks.push(...environment.checks);

  checks.push(await dirtyTreeCheck(input.root, input, ports));

  const files = referencedFilesCheck(input.root, input.cells, ports);
  if (files !== undefined) checks.push(files);

  return checks;
}

function readToolchainMajor(): number | null {
  const candidates = [
    join(homedir(), ".m2", "toolchains.xml"),
    join(process.cwd(), ".mvn", "toolchains.xml"),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const text = readFileSync(file, "utf8");
      const match = text.match(/<version>\s*(\d+)\s*<\/version>/);
      if (match !== null) return Number(match[1]);
    } catch {
      // swarmx: intentional-swallow unreadable toolchain file is treated as absent (read-only probe)
    }
  }
  return null;
}

function fetchErrorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: { code?: string } }).cause;
    if (cause?.code !== undefined) return cause.code;
    return error.message;
  }
  return String(error);
}

async function probeUrl(url: string): Promise<{ ok: boolean; status?: number; error?: string }> {
  try {
    const response = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(4_000) });
    return { ok: response.ok, status: response.status };
  } catch (error) {
    return { ok: false, error: fetchErrorText(error) };
  }
}

export function realPreflightPorts(): PreflightPorts {
  return {
    exists: (path) => existsSync(path),
    which: (command) => Bun.which(command) ?? null,
    environmentFingerprint: () => {
      const relevant = [
        "PATH",
        "JAVA_HOME",
        "ARTIFACTORY_URL",
        "ARTIFACTORY_TOKEN",
        "SONAR_HOST_URL",
        "DATADOG_API_URL",
        "WEBFETCH_URL",
      ].map((key) => `${key}=${process.env[key] ?? ""}`);
      return createHash("sha256").update(relevant.join("\n")).digest("hex");
    },
    probeEnvironment: async (root) => {
      let javaVersion: string | null = null;
      try {
        const result = Bun.spawnSync(["java", "-version"], {
          cwd: root,
          stdout: "pipe",
          stderr: "pipe",
          timeout: 5_000,
        });
        if (result.exitCode === 0 || String(result.stderr ?? "").length > 0) {
          javaVersion = `${result.stdout?.toString() ?? ""}\n${result.stderr?.toString() ?? ""}`.trim() || null;
        }
      } catch {
        javaVersion = null;
      }

      const toolchainMajor = readToolchainMajor();
      const mavenToolchain = toolchainMajor === REQUIRED_JAVA_MAJOR || javaMajor(javaVersion) === REQUIRED_JAVA_MAJOR;

      const snapshot: EnvironmentSnapshot = { javaVersion, mavenToolchain };

      const artifactoryUrl = process.env.ARTIFACTORY_URL;
      if (artifactoryUrl !== undefined && artifactoryUrl.trim() !== "") {
        const token = process.env.ARTIFACTORY_TOKEN;
        try {
          const response = await fetch(artifactoryUrl, {
            method: "GET",
            headers: token === undefined || token === "" ? {} : { "X-JFrog-Art-Api": token },
            signal: AbortSignal.timeout(4_000),
          });
          snapshot.artifactory = {
            ok: response.ok,
            status: response.status,
            detail: response.ok ? undefined : response.statusText,
          };
        } catch (error) {
          snapshot.artifactory = { ok: false, detail: fetchErrorText(error) };
        }
      }

      const sonar = process.env.SONAR_HOST_URL;
      if (sonar !== undefined && sonar.trim() !== "") {
        const probe = await probeUrl(`${sonar.replace(/\/$/, "")}/api/system/status`);
        snapshot.mcp = [{ name: "sonarqube", ok: probe.ok, ...(probe.error === undefined ? {} : { detail: probe.error }) }];
      }

      const endpointEnv: readonly (readonly [string, string | undefined])[] = [
        ["datadog", process.env.DATADOG_API_URL],
        ["webfetch", process.env.WEBFETCH_URL],
      ];
      const configured = endpointEnv.filter((entry): entry is readonly [string, string] => entry[1] !== undefined && entry[1].trim() !== "");
      if (configured.length > 0) {
        snapshot.endpoints = await Promise.all(
          configured.map(async ([name, url]) => ({ name, url, ...(await probeUrl(url)) })),
        );
      }

      return snapshot;
    },
    gitStatus: async (root) => {
      let result: ReturnType<typeof Bun.spawnSync>;
      try {
        result = Bun.spawnSync(["git", "status", "--porcelain"], {
          cwd: root,
          stdout: "pipe",
          stderr: "pipe",
        });
      } catch {
        // git unavailable or the directory vanished: treat as "no repository".
        return null;
      }
      if (result.exitCode !== 0) return null;
      const files = String(result.stdout ?? "")
        .split(/\r?\n/)
        .filter((line) => line.trim() !== "");
      return { dirty: files.length > 0, files };
    },
  };
}
