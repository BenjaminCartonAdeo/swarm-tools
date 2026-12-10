/**
 * Swarm Verify — MCP tool
 */
import { tool } from "@opencode-ai/plugin";
import { runVerificationGate } from "./gate.js";
import { resolveVerificationRoot } from "./paths.js";

/**
 * Run verification gate for a set of files
 *
 * Delegates to the verification worker to run typecheck and tests.
 * Returns structured verification results.
 */
export const swarm_verify = tool({
  description:
    "Run verification gate (typecheck + tests) for files. Returns verification results without blocking. Used by swarm_complete to verify worker output.",
  args: {
    files_touched: tool.schema
      .array(tool.schema.string())
      .describe("Files to verify (typecheck + test discovery)"),
    skip_verification: tool.schema
      .boolean()
      .optional()
      .describe("Skip verification entirely (default: false)"),
     project_path: tool.schema
       .string()
       .optional()
       .describe("Optional subdirectory of the session working directory; cannot widen the containment boundary"),
  },
  async execute(args): Promise<string> {
    try {
      if (args.skip_verification) {
        return JSON.stringify(
          {
            success: true,
            data: {
              passed: true,
              skipped: true,
              reason: "skip_verification=true",
              summary: "Verification skipped by request",
              steps: [],
              blockers: [],
            },
          },
          null,
          2,
        );
      }

      if (!args.files_touched || args.files_touched.length === 0) {
        return JSON.stringify(
          {
            success: true,
            data: {
              passed: true,
              skipped: true,
              reason: "no files_touched provided",
              summary: "No files to verify",
              steps: [],
              blockers: [],
            },
          },
          null,
          2,
        );
      }

      // Canonical root is mandatory: never verify against an unresolved or
      // non-directory path, otherwise the containment boundary is meaningless.
      // Derive the containment boundary from the session working directory, never
      // from a caller-supplied path. A caller may only narrow the boundary to a
      // descendant directory; it can never widen it (e.g. "/" or another repo).
      const projectRoot = resolveVerificationRoot(args.project_path, process.cwd());
      if (!projectRoot) {
        return JSON.stringify(
          {
            success: false,
            error: `Invalid project root (not an existing directory): ${args.project_path ?? process.cwd()}`,
          },
          null,
          2,
        );
      }

      const result = await runVerificationGate(args.files_touched, false, projectRoot);

      return JSON.stringify(
        {
          success: true,
          data: {
            passed: result.passed,
            skipped: false,
            summary: result.summary,
            steps: result.steps.map((s) => ({
              name: s.name,
              command: s.command,
              passed: s.passed,
              exitCode: s.exitCode,
              skipped: s.skipped,
              skipReason: s.skipReason,
              error: s.error?.slice(0, 200), // Truncate for JSON
              output: s.output?.slice(0, 200),
            })),
            blockers: result.blockers,
          },
        },
        null,
        2,
      );
    } catch (error) {
      return JSON.stringify(
        {
          success: false,
          error: `Verification failed: ${error instanceof Error ? error.message : String(error)}`,
        },
        null,
        2,
      );
    }
  },
});

/**
 * Verification tools for plugin registration
 */
export const verificationTools = {
  swarm_verify,
};
