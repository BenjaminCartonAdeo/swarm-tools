#!/usr/bin/env node
/**
 * swarmx — installer/upgrader for the swarmx OpenCode assets.
 *
 * Commands:
 *   install   [--global] [--target <dir>] [--json]
 *   upgrade   [--global] [--target <dir>] [--json]
 *   doctor    [--target <dir>] [--json]
 *   uninstall [--global] [--target <dir>] [--json]
 *
 * Assets (agents, command, skills) are copied from the package's `assets/`
 * directory into the target `.opencode` directory. A manifest records the
 * installed version and the sha256 hash of every managed file so that
 * `upgrade`, `doctor` and `uninstall` can act only on managed assets.
 *
 * Implementation lives under `./swarmx/`: the manifest and install family,
 * the CLI-only lifecycle operator commands, and the shared flag parsing.
 * This file only wires the executable entry point.
 */

export type { CommandResult, DoctorIssue, InstallOptions, Manifest } from "./swarmx/manifest";
export {
  doctor,
  install,
  listAssetFiles,
  resolveAssetsDir,
  resolveTargetDir,
  resolveVersion,
  sha256Buffer,
  sha256File,
  uninstall,
  upgrade,
} from "./swarmx/manifest";
export { runLifecycleCommand } from "./swarmx/lifecycle";
export { main } from "./swarmx/cli";

import { main } from "./swarmx/cli";

if (import.meta.main) {
  main().then((code) => {
    process.exit(code);
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
