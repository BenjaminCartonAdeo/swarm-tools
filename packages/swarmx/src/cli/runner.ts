import { spawn, type ChildProcess } from "node:child_process";

import type { RunToolOptions } from "../types";

import { CliError } from "./clierror";
import { DEFAULT_MAX_BYTES, DEFAULT_SWARM_BINARY, DEFAULT_TIMEOUT_MS, SWARMX_SWARM_BIN_ENV } from "./constants";
import { type ExecTarget, parseCliToolError, spawnFailure } from "./errors";
import { redact } from "./redact";

export interface RawResult {
  readonly stdout: string;
  readonly stderr: string;
}

function resolveBinary(opts: RunToolOptions): string {
  if (opts.binary !== undefined && opts.binary.length > 0) {
    return opts.binary;
  }

  const fromEnv = process.env[SWARMX_SWARM_BIN_ENV];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }

  return DEFAULT_SWARM_BINARY;
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Spawns the CLI with a byte cap, deadline and cancellation, returning raw text.
 *
 * @throws {@link CliError} for every failure mode (never for exit 0).
 */
export function execSwarm(
  cliArgs: readonly string[],
  opts: RunToolOptions,
  target: ExecTarget,
): Promise<RawResult> {
  const binary = resolveBinary(opts);
  const timeoutMs = positiveLimit(opts.timeoutMs, DEFAULT_TIMEOUT_MS);
  const maxBytes = positiveLimit(opts.maxBytes, DEFAULT_MAX_BYTES);
  const signal = opts.signal;

  if (signal?.aborted) {
    return Promise.reject(new CliError("CliAborted", target.tool, redact(`swarm ${target.command} aborted by signal`)));
  }

  return new Promise<RawResult>((resolve, reject) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    let child: ChildProcess;
    try {
      child = spawn(binary, [...cliArgs], {
        cwd: opts.cwd,
        env: opts.env === undefined ? undefined : { ...process.env, ...opts.env },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(spawnFailure(target, binary, error));
      return;
    }

    function cleanup(): void {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
    }

    function finish(settle: () => void): void {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      settle();
    }

    function killChild(): void {
      try {
        child.kill("SIGKILL");
      } catch {
        // The child already exited; nothing left to kill. swarmx: intentional-swallow child already exited
      }
    }

    function onAbort(): void {
      finish(() => {
        killChild();
        reject(
          new CliError(
            "CliAborted",
            target.tool,
            redact(`swarm ${target.command} aborted by signal (child killed)`),
          ),
        );
      });
    }

    function onTimeout(): void {
      finish(() => {
        killChild();
        reject(
          new CliError(
            "CliTimeout",
            target.tool,
            redact(`swarm ${target.command} timed out after ${timeoutMs}ms (child killed)`),
          ),
        );
      });
    }

    function collect(chunk: Buffer, sink: Buffer[]): void {
      if (settled) {
        return;
      }

      const remaining = maxBytes - totalBytes;
      if (chunk.length > remaining) {
        if (remaining > 0) {
          sink.push(chunk.subarray(0, remaining));
        }
        totalBytes = maxBytes;
        finish(() => {
          killChild();
          reject(
            new CliError(
              "CliOutputTooLarge",
              target.tool,
              redact(`swarm ${target.command} output exceeded ${maxBytes} bytes (child killed)`),
            ),
          );
        });
        return;
      }

      sink.push(chunk);
      totalBytes += chunk.length;
    }

    child.stdout?.on("data", (chunk: Buffer) => collect(chunk, stdoutChunks));
    child.stderr?.on("data", (chunk: Buffer) => collect(chunk, stderrChunks));

    child.on("error", (error: Error) => {
      finish(() => reject(spawnFailure(target, binary, error)));
    });

    child.on("close", (code: number | null) => {
      finish(() => {
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");

        if (code === 0) {
          resolve({ stdout, stderr });
          return;
        }

        const toolError = parseCliToolError(stdout);
        const detail = toolError !== undefined
          ? `: ${toolError.message} (${toolError.code})`
          : stderr.trim().length > 0 ? `: ${stderr.trim()}` : "";
        reject(
          new CliError(
            "CliNonZero",
            target.tool,
            redact(`swarm ${target.command} exited with code ${code ?? "unknown"}${detail}`),
            code ?? undefined,
            toolError,
          ),
        );
      });
    });

    timer = setTimeout(onTimeout, timeoutMs);

    if (signal !== undefined) {
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
    }
  });
}
