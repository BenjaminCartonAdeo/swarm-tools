/**
 * swarm CLI dependency detection and installation.
 *
 * Extracted from bin/swarm.ts during the CLI monolith split.
 */
import * as p from "@clack/prompts";
import { spawn } from "child_process";
import { dim } from "./ui.js";

// ============================================================================
// Types
// ============================================================================

export type InstallType = "brew" | "npm" | "bun" | "pnpm" | "yarn" | "paru" | "choco" | "scoop" | "manual";

export interface InstallMethod {
  name: string;
  command: string;
  type: InstallType;
  platforms?: ("darwin" | "linux" | "win32")[];
  requires?: string; // Command that must exist for this method to work
}

export interface Dependency {
  name: string;
  command: string;
  checkArgs: string[];
  required: boolean;
  install: string;
  installType: InstallType;
  installMethods?: InstallMethod[]; // Multiple installation options
  description: string;
}

export interface CheckResult {
  dep: Dependency;
  available: boolean;
  version?: string;
}

// ============================================================================
// Dependencies
// ============================================================================

/**
 * All available installation methods for OpenCode.
 * Ordered by recommendation (curl first as it's most universal).
 */
export const OPENCODE_INSTALL_METHODS: InstallMethod[] = [
  // Universal (works on macOS and Linux)
  {
    name: "curl (recommended)",
    command: "curl -fsSL https://opencode.ai/install | bash",
    type: "manual",
    platforms: ["darwin", "linux"],
    requires: "curl",
  },
  // macOS and Linux package managers
  {
    name: "Homebrew",
    command: "brew install opencode",
    type: "brew",
    platforms: ["darwin", "linux"],
    requires: "brew",
  },
  // Node.js package managers (cross-platform)
  {
    name: "npm",
    command: "npm install -g opencode-ai",
    type: "npm",
    requires: "npm",
  },
  {
    name: "Bun",
    command: "bun install -g opencode-ai",
    type: "bun",
    requires: "bun",
  },
  {
    name: "pnpm",
    command: "pnpm install -g opencode-ai",
    type: "pnpm",
    requires: "pnpm",
  },
  {
    name: "Yarn",
    command: "yarn global add opencode-ai",
    type: "yarn",
    requires: "yarn",
  },
  // Linux-specific
  {
    name: "paru (Arch Linux)",
    command: "paru -S opencode-bin",
    type: "paru",
    platforms: ["linux"],
    requires: "paru",
  },
  // Windows-specific
  {
    name: "Chocolatey",
    command: "choco install opencode",
    type: "choco",
    platforms: ["win32"],
    requires: "choco",
  },
  {
    name: "Scoop",
    command: "scoop bucket add extras && scoop install extras/opencode",
    type: "scoop",
    platforms: ["win32"],
    requires: "scoop",
  },
];

export const DEPENDENCIES: Dependency[] = [
  {
    name: "Bun",
    command: "bun",
    checkArgs: ["--version"],
    required: true,
    install: "curl -fsSL https://bun.sh/install | bash",
    installType: "manual",
    description: "JavaScript runtime (required for CLI)",
  },
  {
    name: "OpenCode",
    command: "opencode",
    checkArgs: ["--version"],
    required: true,
    install: "curl -fsSL https://opencode.ai/install | bash", // Default to curl
    installType: "manual",
    installMethods: OPENCODE_INSTALL_METHODS,
    description: "AI coding assistant (plugin host)",
  },
  // Note: Beads CLI (bd) is NO LONGER required - we use HiveAdapter from swarm-mail
  // which provides the same functionality programmatically without external dependencies
  {
    name: "CASS (Coding Agent Session Search)",
    command: "cass",
    checkArgs: ["--help"],
    required: false,
    install: "https://github.com/Dicklesworthstone/coding_agent_session_search",
    installType: "manual",
    description: "Indexes and searches AI coding agent history for context",
  },
  {
    name: "UBS (Ultimate Bug Scanner)",
    command: "ubs",
    checkArgs: ["--help"],
    required: false,
    install: "https://github.com/Dicklesworthstone/ultimate_bug_scanner",
    installType: "manual",
    description: "AI-powered static analysis for pre-completion bug scanning",
  },
  {
    name: "Ollama",
    command: "ollama",
    checkArgs: ["--version"],
    required: false,
    install: "brew install ollama && ollama pull mxbai-embed-large",
    installType: "brew",
    description: "Local embeddings for semantic memory (embedded in plugin)",
  },
];

// ============================================================================
// Utilities
// ============================================================================

export async function checkCommand(
  cmd: string,
  args: string[],
): Promise<{ available: boolean; version?: string }> {
  return new Promise((resolve) => {
    try {
      const proc = spawn(cmd, args, {
        stdio: ["ignore", "pipe", "pipe"],
      });
      
      let stdout = "";
      proc.stdout?.on("data", (data) => {
        stdout += data.toString();
      });
      
      proc.on("error", () => {
        resolve({ available: false });
      });
      
      proc.on("close", (exitCode) => {
        if (exitCode === 0) {
          const versionMatch = stdout.match(/v?(\d+\.\d+\.\d+)/);
          resolve({ available: true, version: versionMatch?.[1] });
        } else {
          resolve({ available: false });
        }
      });
    } catch {
      resolve({ available: false });
    }
  });
}

export async function runInstall(command: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const proc = spawn("bash", ["-c", command], {
        stdio: "inherit",
      });
      
      proc.on("error", () => {
        resolve(false);
      });
      
      proc.on("close", (exitCode) => {
        resolve(exitCode === 0);
      });
    } catch {
      resolve(false);
    }
  });
}

export async function checkAllDependencies(): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const dep of DEPENDENCIES) {
    const { available, version } = await checkCommand(
      dep.command,
      dep.checkArgs,
    );
    results.push({ dep, available, version });
  }
  return results;
}

/**
 * Get available installation methods for a dependency based on:
 * - Current platform (darwin, linux, win32)
 * - Available package managers on the system
 */
export async function getAvailableInstallMethods(
  methods: InstallMethod[],
): Promise<InstallMethod[]> {
  const platform = process.platform as "darwin" | "linux" | "win32";
  const available: InstallMethod[] = [];

  for (const method of methods) {
    // Check platform compatibility
    if (method.platforms && !method.platforms.includes(platform)) {
      continue;
    }

    // Check if required command is available
    if (method.requires) {
      const { available: cmdAvailable } = await checkCommand(method.requires, ["--version"]);
      // Some commands don't support --version, try --help as fallback
      if (!cmdAvailable) {
        const { available: helpAvailable } = await checkCommand(method.requires, ["--help"]);
        if (!helpAvailable) {
          // Special case: curl doesn't have --version on some systems, check with -V
          if (method.requires === "curl") {
            const { available: curlAvailable } = await checkCommand("curl", ["-V"]);
            if (!curlAvailable) continue;
          } else {
            continue;
          }
        }
      }
    }

    available.push(method);
  }

  return available;
}

/**
 * Prompt user to select an installation method for a dependency
 */
export async function promptInstallMethod(
  dep: Dependency,
  availableMethods: InstallMethod[],
): Promise<InstallMethod | null> {
  if (availableMethods.length === 0) {
    p.log.error(`No installation methods available for ${dep.name} on this system`);
    p.log.message(dim("  You may need to install it manually"));
    return null;
  }

  if (availableMethods.length === 1) {
    // Only one option, use it directly
    return availableMethods[0];
  }

  const selected = await p.select({
    message: `How would you like to install ${dep.name}?`,
    options: availableMethods.map((method) => ({
      value: method,
      label: method.name,
      hint: method.command,
    })),
  });

  if (p.isCancel(selected)) {
    return null;
  }

  return selected;
}
