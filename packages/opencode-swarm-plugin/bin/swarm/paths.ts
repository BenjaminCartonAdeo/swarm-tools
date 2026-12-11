/**
 * Package path and version resolution for the swarm CLI.
 *
 * The CLI runs in two shapes:
 *   - from source: `bin/swarm.ts` (and the modules in `bin/swarm/`)
 *   - bundled:     `dist/bin/swarm.js`
 *
 * `CLI_DIR` reproduces the historical `__dirname` of `bin/swarm.ts` in both
 * shapes so template/skill lookups keep resolving the same locations.
 */
import { existsSync, readFileSync } from "fs";
import { basename, dirname, join } from "path";
import { fileURLToPath } from "url";

const moduleDir = dirname(fileURLToPath(import.meta.url));

export const CLI_DIR = basename(moduleDir) === "swarm" ? dirname(moduleDir) : moduleDir;

let pkgPath = join(CLI_DIR, "..", "package.json");
if (!existsSync(pkgPath)) {
  pkgPath = join(CLI_DIR, "..", "..", "package.json");
}

export const PACKAGE_ROOT = dirname(pkgPath);
const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
export const VERSION: string = pkg.version;
export const PACKAGE_NAME = "opencode-swarm-plugin";

/**
 * Directory containing the bundled global skills (`global-skills/`).
 */
export function getBundledSkillsPath(): string {
  return join(CLI_DIR, "..", "global-skills");
}
