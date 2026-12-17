/**
 * Local verification gate for swarmx review approvals.
 *
 * Runs the checks a completion receipt is made of — `tsc --noEmit`, `bun test`
 * on the touched test files, and (for config-only changes) JSON/YAML manifest
 * parsing — while containing every path inside the canonical project root.
 * Ported out of `catalog.ts` so the containment rules live next to
 * `verify-path.ts` and stay unit-testable.
 *
 * Fail-closed rules:
 * - a missing / non-directory project root aborts before any command runs;
 * - an unsafe `files_touched` entry aborts before the `.test.`/`.spec.` filter
 *   and before any process spawn;
 * - test files are executed by absolute, contained path, never by string
 *   concatenation with the project root;
 * - when neither typecheck nor tests can run, touched JSON/YAML manifests are
 *   parsed so a config-only change still yields an executed check — and an
 *   unparseable manifest fails the receipt;
 * - when no check at all can run, the gate still fails closed.
 */
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

import { resolveCanonicalProjectRoot, safeResolveWithinProject } from "./verify-path";

/** One executed (or skipped) verification step, mirroring the backend gate shape. */
export interface LocalVerificationStep {
  readonly name: string;
  readonly passed: boolean;
  readonly exitCode?: number;
  readonly skipped?: boolean;
  readonly skipReason?: string;
  readonly command?: string;
  readonly output?: string;
  readonly error?: string;
}

export interface LocalVerificationResult {
  readonly passed: boolean;
  readonly summary: string;
  readonly steps: LocalVerificationStep[];
}

const OUTPUT_LIMIT = 1000;

// Both steps fail without running anything: an aborted gate must never be
// mistaken for a partially green one.
function failedResult(summary: string, error: string): LocalVerificationResult {
  return {
    passed: false,
    summary,
    steps: [
      { name: "typecheck", passed: false, exitCode: 1, error },
      { name: "tests", passed: false, exitCode: 1, error },
    ],
  };
}

function capture(result: { readonly stdout: Uint8Array; readonly stderr: Uint8Array }): {
  output?: string;
  error?: string;
} {
  return {
    output: result.stdout.toString().slice(0, OUTPUT_LIMIT),
    error: result.stderr.toString().slice(0, OUTPUT_LIMIT),
  };
}

/** Manifest extensions this gate knows how to parse. */
const MANIFEST_EXTENSIONS = new Set([".json", ".yml", ".yaml"]);

/**
 * Parse a single manifest, returning the failure message or null when valid.
 *
 * JSON manifests accept JSONC (comments and trailing commas), as TypeScript
 * and every editor do for `tsconfig.json` / `jsconfig.json`. Both parsers are
 * synchronous and throw on malformed content; the message is prefixed with
 * the touched path so the failure names the offending file.
 */
function parseManifest(absolutePath: string, file: string): string | null {
  try {
    const content = readFileSync(absolutePath, "utf8");
    if (extname(absolutePath).toLowerCase() === ".json") {
      Bun.JSONC.parse(content);
    } else {
      Bun.YAML.parse(content);
    }
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `Invalid manifest ${file}: ${message}`;
  }
}

interface ManifestRef {
  readonly file: string;
  readonly absolutePath: string;
}

/** Resolves the touched JSON/YAML manifests to contained, de-duplicated paths. */
function collectManifests(
  projectRoot: string,
  filesTouched: readonly string[],
): ManifestRef[] {
  const manifests: ManifestRef[] = [];
  const seen = new Set<string>();
  for (const file of filesTouched) {
    if (!MANIFEST_EXTENSIONS.has(extname(file).toLowerCase())) continue;
    const absolutePath = safeResolveWithinProject(projectRoot, file, { allowAbsolute: true });
    if (absolutePath === null || seen.has(absolutePath)) continue;
    seen.add(absolutePath);
    manifests.push({ file, absolutePath });
  }
  return manifests;
}

// Report the first failure only: one broken manifest is enough to fail.
function firstManifestError(manifests: readonly ManifestRef[]): string | null {
  for (const { file, absolutePath } of manifests) {
    const error = parseManifest(absolutePath, file);
    if (error !== null) return error;
  }
  return null;
}

/**
 * Build the manifest step for config-only changes, or null when the touched
 * files contain no JSON/YAML manifests (the gate then stays failed-closed).
 */
function buildManifestStep(
  projectRoot: string,
  filesTouched: readonly string[],
): LocalVerificationStep | null {
  const manifests = collectManifests(projectRoot, filesTouched);
  if (manifests.length === 0) return null;

  const error = firstManifestError(manifests);
  return {
    name: "manifest",
    command: `validate manifests (${manifests.length} files)`,
    passed: error === null,
    exitCode: error === null ? 0 : 1,
    ...(error === null ? {} : { error }),
  };
}

function invalidProjectRootResult(projectPath: string | undefined): LocalVerificationResult {
  const reason =
    typeof projectPath === "string" && projectPath.trim().length > 0
      ? `Invalid project root (not an existing directory): ${projectPath}`
      : "Project root is required to verify touched files";
  return failedResult(`Local verification failed: ${reason}`, reason);
}

// Containment runs before the test-file filter so a traversal / absolute /
// symlinked path can never be silently dropped as "not a test file".
function validateTouchedPaths(
  projectRoot: string,
  filesTouched: readonly string[],
): LocalVerificationResult | null {
  for (const file of filesTouched) {
    if (safeResolveWithinProject(projectRoot, file, { allowAbsolute: true }) === null) {
      return failedResult(
        "Local verification failed: unsafe path",
        `Unsafe path escapes project root: ${
          typeof file === "string" ? file.trim() : String(file)
        }`,
      );
    }
  }
  return null;
}

function buildTypecheckStep(projectRoot: string): LocalVerificationStep {
  const tsconfig = join(projectRoot, "tsconfig.json");
  if (!existsSync(tsconfig)) {
    return { name: "typecheck", passed: true, skipped: true, skipReason: "No tsconfig.json" };
  }
  const result = Bun.spawnSync(["bunx", "tsc", "--noEmit"], {
    cwd: projectRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    name: "typecheck",
    command: "bunx tsc --noEmit",
    passed: result.exitCode === 0,
    exitCode: result.exitCode,
    ...(result.exitCode === 0 ? {} : capture(result)),
  };
}

// Container paths are already validated; resolve again here so the executed
// argument is the absolute contained path (not `${projectPath}/${file}`).
function collectTestTargets(
  projectRoot: string,
  filesTouched: readonly string[],
): string[] {
  const testFiles = new Set<string>();
  for (const file of filesTouched) {
    if (!file.includes(".test.") && !file.includes(".spec.")) continue;
    const safe = safeResolveWithinProject(projectRoot, file, { allowAbsolute: true });
    if (safe !== null) testFiles.add(safe);
  }
  return [...testFiles];
}

function buildTestsStep(
  projectRoot: string,
  filesTouched: readonly string[],
): LocalVerificationStep {
  const targets = collectTestTargets(projectRoot, filesTouched);
  if (targets.length === 0) {
    return { name: "tests", passed: true, skipped: true, skipReason: "No test files" };
  }
  const result = Bun.spawnSync(["bun", "test", ...targets], {
    cwd: projectRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    name: "tests",
    command: `bun test ${targets.join(" ")}`,
    passed: result.exitCode === 0,
    exitCode: result.exitCode,
    ...(result.exitCode === 0 ? {} : capture(result)),
  };
}

function verificationSummary(passed: boolean, hasExecutedCheck: boolean): string {
  if (passed) return "Local verification passed";
  return hasExecutedCheck
    ? "Local verification failed"
    : "No local verification checks were executed";
}

/**
 * Run the local verification gate for `filesTouched` inside `projectPath`.
 *
 * Returns `{ passed, summary, steps }`; `passed` is true only when at least one
 * check executed and every check passed (skips do not block).
 */
export function runLocalVerification(
  projectPath: string | undefined,
  filesTouched: readonly string[],
): LocalVerificationResult {
  // Without a real directory there is no containment boundary: fail closed.
  const projectRoot = resolveCanonicalProjectRoot(projectPath);
  if (projectRoot === null) return invalidProjectRootResult(projectPath);

  const unsafe = validateTouchedPaths(projectRoot, filesTouched);
  if (unsafe !== null) return unsafe;

  const steps: LocalVerificationStep[] = [
    buildTypecheckStep(projectRoot),
    buildTestsStep(projectRoot, filesTouched),
  ];

  // Config-only changes (package.json, CI workflow) leave both steps skipped,
  // which previously produced a receipt the review gate refused as "no checks
  // executed". Parse the touched manifests so those changes are still gated.
  const hasExecutedCheckBeforeManifest = steps.some((step) => step.skipped !== true);
  if (!hasExecutedCheckBeforeManifest) {
    const manifestStep = buildManifestStep(projectRoot, filesTouched);
    if (manifestStep !== null) steps.push(manifestStep);
  }

  const hasExecutedCheck = steps.some((step) => step.skipped !== true);
  const passed = hasExecutedCheck && steps.every((step) => step.passed);
  return {
    passed,
    summary: verificationSummary(passed, hasExecutedCheck),
    steps,
  };
}
