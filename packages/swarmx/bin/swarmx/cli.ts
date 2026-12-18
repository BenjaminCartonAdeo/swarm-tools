/**
 * Top-level swarmx command dispatch: help/version, the installer family and
 * delegation to the CLI-only lifecycle commands.
 */

import {
  doctor,
  install,
  resolveVersion,
  uninstall,
  upgrade,
  type CommandResult,
  type InstallOptions,
} from "./manifest";
import { LIFECYCLE_COMMANDS, runLifecycleCommand } from "./lifecycle";
import { parseArgs } from "./flags";

function printHelp(): void {
  console.log(`swarmx — installer for swarmx OpenCode assets

Usage:
  swarmx <command> [options]

Commands:
  install     Copy assets into the target .opencode directory
  upgrade     Update changed assets based on the manifest
  doctor      Verify installed assets and manifest
  uninstall   Remove managed assets only

Lifecycle operator commands (CLI-only; exit 0 success, 1 refusal, 2 usage):
  recover [--project <p>] [--effect <id> | --feedback <op>] [--json]
              Recover stale effect/feedback claims; without --project it scans all projects
  unit revoke <unit-id> --expected-fence <n> --reason <reason> [--json]
              Fenced revoke of a RESERVED/BOUND/SUBMITTED WorkUnit
  mission force-close <mission-pk> --expected-fence <n> --owner-session <session-id> --reason <reason> [--json]
              Close a CLOSING mission whose live units have failed mandatory effects
  downgrade --project <p> --yes [--json]
              Request legacy downgrade; refuses while any mission is OPEN or CLOSING

Options:
  --global, -g            Use global OpenCode directory
  --target, --dir, -t     Target .opencode directory
  --install-deps          Run bun install in the target when @libsql/client is missing
  --assets-dir            Override assets directory (tests)
  --json                  JSON output
  --version, -v           Show version
  --help, -h              Show help
`);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv[0] !== undefined && LIFECYCLE_COMMANDS.has(argv[0])) return runLifecycleCommand(argv);
  const parsed = parseArgs(argv);

  if (parsed.showVersion) {
    console.log(resolveVersion());
    return 0;
  }
  if (parsed.help || !parsed.command) {
    printHelp();
    return parsed.help ? 0 : 0;
  }

  const opts: InstallOptions = {
    global: parsed.global,
    target: parsed.target,
    assetsDir: parsed.assetsDir,
    version: parsed.version,
    installDeps: parsed.installDeps,
  };

  try {
    let result: CommandResult;
    switch (parsed.command) {
      case "install":
        result = await install(opts);
        break;
      case "upgrade":
        result = await upgrade(opts);
        break;
      case "doctor":
        result = await doctor(opts);
        break;
      case "uninstall":
        result = await uninstall(opts);
        break;
      default:
        console.error(`Unknown command: ${parsed.command}`);
        printHelp();
        return 2;
    }

    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(result.message ?? "OK");
      if (result.updated && result.updated.length > 0) {
        for (const f of result.updated) console.log(`  updated: ${f}`);
      }
      if (result.removed && result.removed.length > 0) {
        for (const f of result.removed) console.log(`  removed: ${f}`);
      }
      if (result.issues && result.issues.length > 0) {
        for (const issue of result.issues) console.log(`  - ${issue}`);
      }
    }

    return result.ok ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.json) {
      console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(message);
    }
    return 1;
  }
}
