/**
 * Profile-aware, read-only preflight for `swarm_start_mission` (Task 18).
 *
 * Nothing here runs a build, a test or a formatter: the checks only look at the
 * file system, PATH and `git status --porcelain`. A check that reports
 * `severity: "block"` with `ok: false` must stop mission creation; `"warn"`
 * checks are advisory.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import type { CellSpec } from "./types.js";

export type Profile = "maven" | "gradle" | "node" | "python" | "go" | "generic";

export interface PreflightCheck {
  name: string;
  ok: boolean;
  severity: "block" | "warn";
  detail: string;
}

export interface PreflightPorts {
  exists(path: string): boolean;
  which(command: string): string | null;
  gitStatus(root: string): Promise<{ dirty: boolean; files: string[] } | null>;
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

  checks.push(await dirtyTreeCheck(input.root, input, ports));

  const files = referencedFilesCheck(input.root, input.cells, ports);
  if (files !== undefined) checks.push(files);

  return checks;
}

export function realPreflightPorts(): PreflightPorts {
  return {
    exists: (path) => existsSync(path),
    which: (command) => Bun.which(command) ?? null,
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
