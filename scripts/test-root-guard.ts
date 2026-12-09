/**
 * Refuses `bun test` at the repository root.
 *
 * Bun runs every discovered file in a single process, so package suites share
 * `globalThis`, one HOME database and one environment. They pass alone and fail
 * together (see the CI history: 61 failures in one process, 0 per package).
 *
 * `bun run test` goes through turbo: one process per package. For a focused
 * run, `cd` into the package first.
 */
import { join } from "node:path";

const root = join(import.meta.dir, "..");

if (process.cwd() === root) {
  console.error(
    [
      "Refusing to run every package in one Bun process.",
      "",
      "  bun run test                     # one process per package (turbo)",
      "  cd packages/<name> && bun test   # a focused run, isolated",
    ].join("\n"),
  );
  process.exit(1);
}
