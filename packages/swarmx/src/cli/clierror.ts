import type { CliErrorCode, CliToolError } from "../types";

/**
 * Typed CLI failure.
 *
 * `tool` identifies the backend tool (or the CLI sub-command) and `exitCode`
 * is populated only when the child actually exited with a code.
 */
export class CliError extends Error {
  readonly code: CliErrorCode;
  readonly tool: string;
  readonly exitCode?: number;
  /** Backend tool error parsed from stdout, when the CLI printed one. */
  readonly toolError?: CliToolError;

  /**
   * @param code - machine-readable failure category.
   * @param tool - tool or sub-command that failed.
   * @param message - already-redacted, actionable human message.
   * @param exitCode - child exit status when available.
   * @param toolError - backend tool error carried on stdout, when present.
   */
  constructor(
    code: CliErrorCode,
    tool: string,
    message: string,
    exitCode?: number,
    toolError?: CliToolError,
  ) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.tool = tool;
    if (exitCode !== undefined) {
      this.exitCode = exitCode;
    }
    if (toolError !== undefined) {
      this.toolError = toolError;
    }
  }
}
