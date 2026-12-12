/**
 * swarm CLI branding, colors and update notifications.
 *
 * Extracted from bin/swarm.ts during the CLI monolith split.
 */
import { PACKAGE_NAME, VERSION } from "./paths.js";

// ============================================================================
// ASCII Art & Branding
// ============================================================================

export const BEE = `
    \\ \` - ' /
   - .(o o). -
    (  >.<  )
     /|   |\\
    (_|   |_)  bzzzz...
`;

export const BANNER = `
 ███████╗██╗    ██╗ █████╗ ██████╗ ███╗   ███╗
 ██╔════╝██║    ██║██╔══██╗██╔══██╗████╗ ████║
 ███████╗██║ █╗ ██║███████║██████╔╝██╔████╔██║
 ╚════██║██║███╗██║██╔══██║██╔══██╗██║╚██╔╝██║
 ███████║╚███╔███╔╝██║  ██║██║  ██║██║ ╚═╝ ██║
 ╚══════╝ ╚══╝╚══╝ ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝     ╚═╝
`;

export const TAGLINE = "Multi-agent coordination for OpenCode";

export const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
export const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
export const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
export const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
export const magenta = (s: string) => `\x1b[35m${s}\x1b[0m`;
export const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
export const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
export const gray = (s: string) => `\x1b[90m${s}\x1b[0m`;
export const white = (s: string) => `\x1b[37m${s}\x1b[0m`;


// ============================================================================
// Messages
// ============================================================================

const MESSAGES: string[] = [
  "The hive awaits your command.",
  "Ready to coordinate the swarm!",
  "Let's build something awesome together.",
  "Parallel agents, standing by.",
  "Time to orchestrate some magic!",
  "The bees are ready to work.",
  "Bzzzz... initializing swarm intelligence.",
  "Many agents, one mission.",
];

export function getRandomMessage(): string {
  return MESSAGES[Math.floor(Math.random() * MESSAGES.length)];
}

export function getDecoratedBee(): string {
  return cyan(BEE);
}

// ============================================================================
// Update Checking
// ============================================================================

export interface UpdateInfo {
  current: string;
  latest: string;
  updateAvailable: boolean;
}

export async function checkForUpdates(): Promise<UpdateInfo | null> {
  try {
    const response = await fetch(
      `https://registry.npmjs.org/${PACKAGE_NAME}/latest`,
      {
        signal: AbortSignal.timeout(3000), // 3 second timeout
      },
    );
    if (!response.ok) return null;
    const data = await response.json();
    const latest = data.version;
    const updateAvailable =
      latest !== VERSION && compareVersions(latest, VERSION) > 0;
    return { current: VERSION, latest, updateAvailable };
  } catch {
    return null; // Silently fail - don't block CLI
  }
}

export function compareVersions(a: string, b: string): number {
  const partsA = a.split(".").map(Number);
  const partsB = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (partsA[i] > partsB[i]) return 1;
    if (partsA[i] < partsB[i]) return -1;
  }
  return 0;
}

export function showUpdateNotification(info: UpdateInfo) {
  if (info.updateAvailable) {
    console.log();
    console.log(
      yellow("  ╭─────────────────────────────────────────────────────╮"),
    );
    console.log(
      yellow("  │") +
        "  Update available! " +
        dim(info.current) +
        " → " +
        green(info.latest) +
        "                " +
        yellow("│"),
    );
    console.log(
      yellow("  │") +
        "  Run: " +
        cyan("npm install -g " + PACKAGE_NAME + "@latest") +
        "  " +
        yellow("│"),
    );
    console.log(
      yellow("  │") +
        "  Or:  " +
        cyan("swarm update") +
        "                                " +
        yellow("│"),
    );
    console.log(
      yellow("  ╰─────────────────────────────────────────────────────╯"),
    );
    console.log();
  }
}
