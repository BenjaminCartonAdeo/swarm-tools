/**
 * `swarm setup` — interactive installer, split by phase.
 *
 * Extracted from bin/swarm.ts during the CLI monolith split. Each phase is a
 * small function; `setup()` only sequences them.
 */
import * as p from "@clack/prompts";
import {
  existsSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import {
  checkBeadsMigrationNeeded,
  importJsonlToPGLite,
  mergeHistoricBeads,
  migrateBeadsToHive,
} from "../../dist/hive.js";
import {
  getLibSQLProjectTempDirName,
  migratePGliteToLibSQL,
  pgliteExists,
} from "swarm-mail";
import { VERSION, getBundledSkillsPath } from "./paths.js";
import {
  BANNER,
  cyan,
  dim,
  getDecoratedBee,
  getRandomMessage,
  magenta,
  yellow,
} from "./ui.js";
import { mkdirWithStatus, rmWithStatus, writeFileWithStatus, type FileStats } from "./io.js";
import {
  DEPENDENCIES,
  checkAllDependencies,
  checkCommand,
  getAvailableInstallMethods,
  promptInstallMethod,
  runInstall,
} from "./dependencies.js";
import {
  BUNDLED_SKILL_MARKER_FILENAME,
  listDirectoryNames,
  syncBundledSkillsToGlobal,
} from "./skills-sync.js";
import { updateAgentsMdFile } from "./agents-md.js";
import {
  SWARM_COMMAND,
  getPlannerAgent,
  getPluginWrapper,
  getResearcherAgent,
  getWorkerAgent,
} from "./templates.js";

// ============================================================================
// Model Configuration
// ============================================================================

interface ModelOption {
  value: string;
  label: string;
  hint: string;
}

const COORDINATOR_MODELS: ModelOption[] = [
  {
    value: "anthropic/claude-sonnet-4-5",
    label: "Claude Sonnet 4.5",
    hint: "Best balance of speed and capability (recommended)",
  },
  {
    value: "anthropic/claude-opus-4-5",
    label: "Claude Opus 4.5",
    hint: "Most capable, slower and more expensive",
  },
  {
    value: "openai/gpt-4o",
    label: "GPT-4o",
    hint: "Fast, good for most tasks",
  },
  {
    value: "google/gemini-2.0-flash",
    label: "Gemini 2.0 Flash",
    hint: "Fast and capable",
  },
  {
    value: "google/gemini-1.5-pro",
    label: "Gemini 1.5 Pro",
    hint: "More capable, larger context",
  },
];

const WORKER_MODELS: ModelOption[] = [
  {
    value: "anthropic/claude-haiku-4-5",
    label: "Claude Haiku 4.5",
    hint: "Fast and cost-effective (recommended)",
  },
  {
    value: "anthropic/claude-sonnet-4-5",
    label: "Claude Sonnet 4.5",
    hint: "More capable, slower",
  },
  {
    value: "openai/gpt-4o-mini",
    label: "GPT-4o Mini",
    hint: "Fast and cheap",
  },
  {
    value: "google/gemini-2.0-flash",
    label: "Gemini 2.0 Flash",
    hint: "Fast and capable",
  },
];

interface InstallPaths {
  configDir: string;
  pluginDir: string;
  commandDir: string;
  agentDir: string;
  pluginPath: string;
  commandPath: string;
  plannerAgentPath: string;
  workerAgentPath: string;
  researcherAgentPath: string;
  swarmAgentDir: string;
  legacyPlannerPath: string;
  legacyWorkerPath: string;
  legacyResearcherPath: string;
  skillsDir: string;
}

function resolveInstallPaths(): InstallPaths {
  const configDir = join(homedir(), ".config", "opencode");
  const pluginDir = join(configDir, "plugin");
  const commandDir = join(configDir, "command");
  const agentDir = join(configDir, "agent");

  const pluginPath = join(pluginDir, "swarm.ts");
  const commandPath = join(commandDir, "swarm.md");
  // OpenCode expects flat agent paths with hyphens (swarm-worker.md), not nested (swarm/worker.md)
  const plannerAgentPath = join(agentDir, "swarm-planner.md");
  const workerAgentPath = join(agentDir, "swarm-worker.md");
  const researcherAgentPath = join(agentDir, "swarm-researcher.md");
  // Legacy nested paths (for detection/cleanup)
  const swarmAgentDir = join(agentDir, "swarm");
  const legacyPlannerPath = join(swarmAgentDir, "planner.md");
  const legacyWorkerPath = join(swarmAgentDir, "worker.md");
  const legacyResearcherPath = join(swarmAgentDir, "researcher.md");
  const skillsDir = join(configDir, "skill");

  return {
    configDir,
    pluginDir,
    commandDir,
    agentDir,
    pluginPath,
    commandPath,
    plannerAgentPath,
    workerAgentPath,
    researcherAgentPath,
    swarmAgentDir,
    legacyPlannerPath,
    legacyWorkerPath,
    legacyResearcherPath,
    skillsDir,
  };
}

async function ensureRuntime(): Promise<void> {
  // CRITICAL: Check for Bun first - the CLI requires Bun runtime
  const bunCheck = await checkCommand("bun", ["--version"]);
  if (!bunCheck.available) {
    p.log.error("Bun is required but not installed!");
    console.log();
    console.log(dim("  The swarm CLI requires Bun runtime for Bun-specific APIs."));
    console.log();
    console.log("  Install Bun:");
    console.log(cyan("    curl -fsSL https://bun.sh/install | bash"));
    console.log();
    console.log(dim("  Or via Homebrew:"));
    console.log(cyan("    brew install oven-sh/bun/bun"));
    console.log();
    process.exit(1);
  }
  p.log.success(`Bun v${bunCheck.version} detected`);
}

async function migrateLegacyDatabase(): Promise<void> {
  // Migrate legacy database if present (do this first, before config check)
  const cwd = process.cwd();
  const tempDirName = getLibSQLProjectTempDirName(cwd);
  const tempDir = join(tmpdir(), tempDirName);
  const pglitePath = join(tempDir, "streams");
  const libsqlPath = join(tempDir, "streams.db");
  
  if (pgliteExists(pglitePath)) {
    const migrateSpinner = p.spinner();
    migrateSpinner.start("Migrating...");
    
    try {
      const result = await migratePGliteToLibSQL({
        pglitePath,
        libsqlPath,
        dryRun: false,
        onProgress: () => {},
      });
      
      const total = result.memories.migrated + result.beads.migrated;
      if (total > 0) {
        migrateSpinner.stop(`Migrated ${result.memories.migrated} memories, ${result.beads.migrated} cells`);
      } else {
        migrateSpinner.stop("Migrated");
      }
      
      if (result.errors.length > 0) {
        p.log.warn(`${result.errors.length} errors during migration`);
      }
    } catch (error) {
      migrateSpinner.stop("Migration failed");
      p.log.error(error instanceof Error ? error.message : String(error));
    }
  }
}

async function handleExistingInstall(paths: InstallPaths, forceReinstall: boolean): Promise<boolean> {
  const { pluginDir, commandDir, agentDir, pluginPath, commandPath, plannerAgentPath, workerAgentPath, researcherAgentPath, legacyPlannerPath, legacyWorkerPath, legacyResearcherPath, swarmAgentDir } = paths;

  const existingFiles = [
    pluginPath,
    commandPath,
    plannerAgentPath,
    workerAgentPath,
    researcherAgentPath,
    legacyPlannerPath,
    legacyWorkerPath,
    legacyResearcherPath,
  ].filter((f) => existsSync(f));

  if (existingFiles.length > 0 && !forceReinstall) {
    p.log.success("Swarm is already configured!");
    p.log.message(dim("  Found " + existingFiles.length + "/5 config files"));

    const action = await p.select({
      message: "What would you like to do?",
      options: [
        {
          value: "skip",
          label: "Keep existing config",
          hint: "Exit without changes",
        },
        {
          value: "models",
          label: "Update agent models",
          hint: "Keep customizations, just change models",
        },
        {
          value: "reinstall",
          label: "Reinstall everything",
          hint: "Check deps, sync bundled skills, regenerate config files",
        },
      ],
    });

    if (p.isCancel(action) || action === "skip") {
      p.outro("Config unchanged. Run 'swarm config' to see file locations.");
      return;
    }

    if (action === "models") {
      // Quick model update flow
      const coordinatorModel = await p.select({
        message: "Select coordinator model:",
        options: COORDINATOR_MODELS,
        initialValue: "anthropic/claude-sonnet-4-5",
      });

      if (p.isCancel(coordinatorModel)) {
        p.cancel("Setup cancelled");
        process.exit(0);
      }

      const workerModel = await p.select({
        message: "Select worker model:",
        options: WORKER_MODELS,
        initialValue: "anthropic/claude-haiku-4-5",
      });

      if (p.isCancel(workerModel)) {
        p.cancel("Setup cancelled");
        process.exit(0);
      }

      // Update model lines in agent files (check both nested and legacy paths)
      const plannerPaths = [plannerAgentPath, legacyPlannerPath].filter(existsSync);
      const workerPaths = [workerAgentPath, legacyWorkerPath].filter(existsSync);

      for (const path of plannerPaths) {
        const content = readFileSync(path, "utf-8");
        const updated = content.replace(
          /^model: .+$/m,
          `model: ${coordinatorModel}`,
        );
        writeFileSync(path, updated);
      }
      if (plannerPaths.length > 0) {
        p.log.success("Planner: " + coordinatorModel);
      }

      for (const path of workerPaths) {
        const content = readFileSync(path, "utf-8");
        const updated = content.replace(
          /^model: .+$/m,
          `model: ${workerModel}`,
        );
        writeFileSync(path, updated);
      }
      if (workerPaths.length > 0) {
        p.log.success("Worker: " + workerModel);
      }

      p.outro("Models updated! Your customizations are preserved.");
      return false;
    }
    if (action === "reinstall") {
      p.log.step("Reinstalling swarm configuration...");
      p.log.message(dim("  This will check dependencies, sync skills, and update config files"));
    }
  }

  return true;

}

async function ensureDependencies(nonInteractive: boolean): Promise<void> {
  // Full setup flow
  const s = p.spinner();
  s.start("Checking dependencies...");

  const results = await checkAllDependencies();

  s.stop("Dependencies checked");

  const required = results.filter((r) => r.dep.required);
  const optional = results.filter((r) => !r.dep.required);
  const requiredMissing = required.filter((r) => !r.available);
  const optionalMissing = optional.filter((r) => !r.available);

  for (const { dep, available } of results) {
    if (available) {
      p.log.success(dep.name);
    } else if (dep.required) {
      p.log.error(dep.name + " (required)");
    } else {
      p.log.warn(dep.name + " (optional)");
    }
  }

  if (requiredMissing.length > 0) {
    p.log.step("Missing " + requiredMissing.length + " required dependencies");

    for (const { dep } of requiredMissing) {
      const shouldInstall = await p.confirm({
        message: "Install " + dep.name + "? (" + dep.description + ")",
        initialValue: true,
      });

      if (p.isCancel(shouldInstall)) {
        p.cancel("Setup cancelled");
        process.exit(0);
      }

      if (shouldInstall) {
        // Check if this dependency has multiple installation methods
        if (dep.installMethods && dep.installMethods.length > 0) {
          // Detect available methods on this system
          const detectSpinner = p.spinner();
          detectSpinner.start("Detecting available installation methods...");
          const availableMethods = await getAvailableInstallMethods(dep.installMethods);
          detectSpinner.stop(`Found ${availableMethods.length} installation method(s)`);

          // Prompt user to select method
          const selectedMethod = await promptInstallMethod(dep, availableMethods);
          
          if (!selectedMethod) {
            p.log.warn("Skipping " + dep.name + " - no installation method selected");
            continue;
          }

          const installSpinner = p.spinner();
          installSpinner.start(`Installing ${dep.name} via ${selectedMethod.name}...`);

          const success = await runInstall(selectedMethod.command);

          if (success) {
            installSpinner.stop(dep.name + " installed");
          } else {
            installSpinner.stop("Failed to install " + dep.name);
            p.log.error("Command failed: " + selectedMethod.command);
            p.log.message(dim("  Try running the command manually in your terminal"));
          }
        } else {
          // Fallback to single install command
          const installSpinner = p.spinner();
          installSpinner.start("Installing " + dep.name + "...");

          const success = await runInstall(dep.install);

          if (success) {
            installSpinner.stop(dep.name + " installed");
          } else {
            installSpinner.stop("Failed to install " + dep.name);
            p.log.error("Manual install: " + dep.install);
          }
        }
      } else {
        p.log.warn("Skipping " + dep.name + " - swarm may not work correctly");
      }
    }
  }

  // Only prompt for optional deps if there are missing ones (skip in non-interactive mode)
  if (optionalMissing.length > 0 && !nonInteractive) {
    const installable = optionalMissing.filter(
      (r) => r.dep.installType !== "manual",
    );

    if (installable.length > 0) {
      const toInstall = await p.multiselect({
        message: "Install optional dependencies?",
        options: installable.map(({ dep }) => ({
          value: dep.name,
          label: dep.name,
          hint: dep.description,
        })),
        required: false,
      });

      if (p.isCancel(toInstall)) {
        p.cancel("Setup cancelled");
        process.exit(0);
      }

      if (Array.isArray(toInstall) && toInstall.length > 0) {
        for (const name of toInstall) {
          const { dep } = installable.find((r) => r.dep.name === name)!;

          if (dep.name === "Agent Mail") {
            const goResult = results.find((r) => r.dep.name === "Go");
            if (!goResult?.available) {
              p.log.warn("Agent Mail requires Go. Installing Go first...");
              const goDep = DEPENDENCIES.find((d) => d.name === "Go")!;
              const goSpinner = p.spinner();
              goSpinner.start("Installing Go...");
              const goSuccess = await runInstall(goDep.install);
              if (goSuccess) {
                goSpinner.stop("Go installed");
              } else {
                goSpinner.stop("Failed to install Go");
                p.log.error("Cannot install Agent Mail without Go");
                continue;
              }
            }
          }

          const installSpinner = p.spinner();
          installSpinner.start("Installing " + dep.name + "...");

          const success = await runInstall(dep.install);

          if (success) {
            installSpinner.stop(dep.name + " installed");
          } else {
            installSpinner.stop("Failed to install " + dep.name);
            p.log.message("  Manual: " + dep.install);
          }
        }
      }
    }

    const manual = optionalMissing.filter(
      (r) => r.dep.installType === "manual",
    );
    if (manual.length > 0) {
      p.log.step("Manual installation required:");
      for (const { dep } of manual) {
        p.log.message("  " + dep.name + ": " + dep.install);
      }
    }
  }
}

async function migrateLegacyProjectData(cwd: string): Promise<void> {
  // Check for .beads → .hive migration
  p.log.step("Checking for legacy .beads directory...");
  const migrationCheck = checkBeadsMigrationNeeded(cwd);
  if (migrationCheck.needed) {
    p.log.warn("Found legacy .beads directory");
    p.log.message(dim("  Path: " + migrationCheck.beadsPath));
    p.log.message(dim("  Will rename to .hive/ and merge history"));
    
    const shouldMigrate = await p.confirm({
      message: "Migrate .beads to .hive? (recommended)",
      initialValue: true,
    });

    if (p.isCancel(shouldMigrate)) {
      p.cancel("Setup cancelled");
      process.exit(0);
    }

    if (shouldMigrate) {
      const migrateSpinner = p.spinner();
      migrateSpinner.start("Migrating .beads to .hive...");
      
      try {
        const result = await migrateBeadsToHive(cwd);
        if (result.migrated) {
          migrateSpinner.stop("Renamed .beads/ → .hive/");
          p.log.success("Directory migration complete");
          
          // Merge historic beads into issues.jsonl
          migrateSpinner.start("Merging historic cells...");
          const mergeResult = await mergeHistoricBeads(cwd);
          if (mergeResult.merged > 0) {
            migrateSpinner.stop("Historic cells merged");
            p.log.success(`Merged ${mergeResult.merged} cells (${mergeResult.skipped} already present)`);
          } else {
            migrateSpinner.stop("No historic cells to merge");
          }
          
          // Import JSONL into PGLite database
          migrateSpinner.start("Importing to database...");
          const importResult = await importJsonlToPGLite(cwd);
          migrateSpinner.stop("Database import complete");
          if (importResult.imported > 0 || importResult.updated > 0) {
            p.log.success(`Database: ${importResult.imported} imported, ${importResult.updated} updated`);
          }
        } else {
          migrateSpinner.stop("Migration skipped");
          p.log.warn(result.reason || "Unknown reason");
        }
      } catch (error) {
        migrateSpinner.stop("Migration failed");
        p.log.error(error instanceof Error ? error.message : String(error));
      }
    } else {
      p.log.warn("Skipping migration - .beads will continue to work but is deprecated");
    }
  } else {
    p.log.message(dim("  No legacy .beads directory found"));
  }
}

async function removeLegacyMcpServer(configDir: string): Promise<void> {
  // Check for legacy semantic-memory MCP server in OpenCode config
  p.log.step("Checking for legacy MCP servers...");
  const opencodeConfigPath = join(configDir, 'config.json');
  if (existsSync(opencodeConfigPath)) {
    try {
      const opencodeConfig = JSON.parse(readFileSync(opencodeConfigPath, 'utf-8'));
      if (opencodeConfig.mcpServers?.['semantic-memory']) {
        p.log.warn('Found legacy semantic-memory MCP server');
        p.log.message(dim('  Semantic memory is now embedded in the plugin'));
        
        const removeMcp = await p.confirm({
          message: 'Remove from MCP servers config?',
          initialValue: true,
        });

        if (p.isCancel(removeMcp)) {
          p.cancel('Setup cancelled');
          process.exit(0);
        }

        if (removeMcp) {
          delete opencodeConfig.mcpServers['semantic-memory'];
          writeFileSync(opencodeConfigPath, JSON.stringify(opencodeConfig, null, 2));
          p.log.success('Removed semantic-memory from MCP servers');
          p.log.message(dim(`  Updated: ${opencodeConfigPath}`));
        } else {
          p.log.warn('Keeping legacy MCP - you may see duplicate semantic-memory tools');
        }
      } else {
        p.log.message(dim('  No legacy MCP servers found'));
      }
    } catch (error) {
      p.log.message(dim('  Could not parse OpenCode config (skipping MCP check)'));
    }
  } else {
    p.log.message(dim('  No OpenCode config found (skipping MCP check)'));
  }
}

async function selectModels(nonInteractive: boolean): Promise<{ coordinatorModel: string; workerModel: string; liteModel: string }> {
  // Model defaults: opus for coordinator, sonnet for worker, haiku for lite
  const DEFAULT_COORDINATOR = "anthropic/claude-opus-4-5";
  const DEFAULT_WORKER = "anthropic/claude-sonnet-4-5";
  const DEFAULT_LITE = "opencode-go/deepseek-v4.1-flash";

  // Model selection (skip if non-interactive)
  let coordinatorModel: string;
  let workerModel: string;
  let liteModel: string;

  if (nonInteractive) {
    coordinatorModel = DEFAULT_COORDINATOR;
    workerModel = DEFAULT_WORKER;
    liteModel = DEFAULT_LITE;
    p.log.step("Using default models:");
    p.log.message(dim(`  Coordinator: ${coordinatorModel}`));
    p.log.message(dim(`  Worker: ${workerModel}`));
    p.log.message(dim(`  Lite: ${liteModel}`));
  } else {
    p.log.step("Configuring swarm agents...");
    p.log.message(dim("  Coordinator handles orchestration, worker executes tasks"));

    const selectedCoordinator = await p.select({
      message: "Select coordinator model (for orchestration/planning):",
      options: [
        {
          value: "anthropic/claude-opus-4-5",
          label: "Claude Opus 4.5",
          hint: "Most capable, best for complex orchestration (recommended)",
        },
        {
          value: "anthropic/claude-sonnet-4-5",
          label: "Claude Sonnet 4.5",
          hint: "Good balance of speed and capability",
        },
        {
          value: "anthropic/claude-haiku-4-5",
          label: "Claude Haiku 4.5",
          hint: "Fast and cost-effective",
        },
        {
          value: "openai/gpt-4o",
          label: "GPT-4o",
          hint: "Fast, good for most tasks",
        },
        {
          value: "openai/gpt-4-turbo",
          label: "GPT-4 Turbo",
          hint: "Powerful, more expensive",
        },
        {
          value: "google/gemini-2.0-flash",
          label: "Gemini 2.0 Flash",
          hint: "Fast and capable",
        },
        {
          value: "google/gemini-1.5-pro",
          label: "Gemini 1.5 Pro",
          hint: "More capable",
        },
      ],
      initialValue: DEFAULT_COORDINATOR,
    });

    if (p.isCancel(selectedCoordinator)) {
      p.cancel("Setup cancelled");
      process.exit(0);
    }
    coordinatorModel = selectedCoordinator;

    const selectedWorker = await p.select({
      message: "Select worker model (for task execution):",
      options: [
        {
          value: "anthropic/claude-sonnet-4-5",
          label: "Claude Sonnet 4.5",
          hint: "Best balance of speed and capability (recommended)",
        },
        {
          value: "anthropic/claude-haiku-4-5",
          label: "Claude Haiku 4.5",
          hint: "Fast and cost-effective",
        },
        {
          value: "anthropic/claude-opus-4-5",
          label: "Claude Opus 4.5",
          hint: "Most capable, slower",
        },
        {
          value: "openai/gpt-4o",
          label: "GPT-4o",
          hint: "Fast, good for most tasks",
        },
        {
          value: "openai/gpt-4-turbo",
          label: "GPT-4 Turbo",
          hint: "Powerful, more expensive",
        },
        {
          value: "google/gemini-2.0-flash",
          label: "Gemini 2.0 Flash",
          hint: "Fast and capable",
        },
        {
          value: "google/gemini-1.5-pro",
          label: "Gemini 1.5 Pro",
          hint: "More capable",
        },
      ],
      initialValue: DEFAULT_WORKER,
    });

    if (p.isCancel(selectedWorker)) {
      p.cancel("Setup cancelled");
      process.exit(0);
    }
    workerModel = selectedWorker;

    // Lite model selection for simple tasks (docs, tests)
    const selectedLite = await p.select({
      message: "Select lite model (for docs, tests, simple edits):",
      options: [
        {
          value: "opencode-go/deepseek-v4.1-flash",
          label: "DeepSeek V4.1 Flash (opencode-go)",
          hint: "Fast and cost-effective (recommended)",
        },
        {
          value: "anthropic/claude-haiku-4-5",
          label: "Claude Haiku 4.5",
          hint: "Fast and cost-effective",
        },
        {
          value: "anthropic/claude-sonnet-4-5",
          label: "Claude Sonnet 4.5",
          hint: "More capable, slower",
        },
        {
          value: "openai/gpt-4o-mini",
          label: "GPT-4o Mini",
          hint: "Fast and cheap",
        },
        {
          value: "google/gemini-2.0-flash",
          label: "Gemini 2.0 Flash",
          hint: "Fast and capable",
        },
      ],
      initialValue: DEFAULT_LITE,
    });

    if (p.isCancel(selectedLite)) {
      p.cancel("Setup cancelled");
      process.exit(0);
    }
    liteModel = selectedLite;
  }

  p.log.success("Selected models:");
  p.log.message(dim(`  Coordinator: ${coordinatorModel}`));
  p.log.message(dim(`  Worker: ${workerModel}`));
  p.log.message(dim(`  Lite: ${liteModel}`));

  return { coordinatorModel, workerModel, liteModel };

}

function writeOpenCodeConfig(paths: InstallPaths, models: { coordinatorModel: string; workerModel: string; liteModel: string }): FileStats {
  const {
    pluginDir, commandDir, agentDir, swarmAgentDir, skillsDir,
    pluginPath, commandPath, plannerAgentPath, workerAgentPath, researcherAgentPath,
    legacyPlannerPath, legacyWorkerPath, legacyResearcherPath,
  } = paths;

  const stats: FileStats = { created: 0, updated: 0, unchanged: 0 };

  // Migrate legacy "skills" → "skill" for OpenCode compatibility
  const legacySkillsDir = join(paths.configDir, "skills");
  if (existsSync(legacySkillsDir) && !existsSync(skillsDir)) {
    p.log.step("Migrating skills directory...");
    try {
      renameSync(legacySkillsDir, skillsDir);
      p.log.message(dim(`  Renamed: ${legacySkillsDir} → ${skillsDir}`));
    } catch (err) {
      p.log.warn(`Could not migrate skills directory: ${err}`);
    }
  }

  // Create directories if needed
  p.log.step("Creating configuration directories...");
  for (const dir of [pluginDir, commandDir, agentDir, swarmAgentDir, skillsDir]) {
    mkdirWithStatus(dir);
  }

  // Write plugin and command files
  p.log.step("Writing configuration files...");
  const pluginContent = getPluginWrapper().replace(/__SWARM_LITE_MODEL__/g, liteModel);
  stats[writeFileWithStatus(pluginPath, pluginContent, "Plugin")]++;
  stats[writeFileWithStatus(commandPath, SWARM_COMMAND, "Command")]++;

  // Write nested agent files (swarm-planner.md, swarm-worker.md, swarm-researcher.md)
  // This is the format used by Task(subagent_type="swarm-worker")
  p.log.step("Writing agent configuration...");
  stats[writeFileWithStatus(plannerAgentPath, getPlannerAgent(coordinatorModel as string), "Planner agent")]++;
  stats[writeFileWithStatus(workerAgentPath, getWorkerAgent(workerModel as string), "Worker agent")]++;
  stats[writeFileWithStatus(researcherAgentPath, getResearcherAgent(workerModel as string), "Researcher agent")]++;

  // Clean up legacy nested agent files if they exist (swarm/planner.md -> swarm-planner.md)
  if (existsSync(legacyPlannerPath) || existsSync(legacyWorkerPath) || existsSync(legacyResearcherPath)) {
    p.log.step("Cleaning up legacy nested agent files...");
  }
  rmWithStatus(legacyPlannerPath, "legacy swarm/planner");
  rmWithStatus(legacyWorkerPath, "legacy swarm/worker");
  rmWithStatus(legacyResearcherPath, "legacy swarm/researcher");
  // Clean up empty swarm directory if it exists
  if (existsSync(swarmAgentDir)) {
    try {
      rmdirSync(swarmAgentDir);
    } catch {
      // Directory not empty or doesn't exist, ignore
    }
  }

  p.log.message(dim(`  Skills directory: ${skillsDir}`));

  return stats;

}

function syncBundledSkills(paths: InstallPaths): string[] {
  const { skillsDir } = paths;

  // Show bundled skills info (and optionally sync to global skills dir)
  const bundledSkillsPath = getBundledSkillsPath();
  const bundledSkills = listDirectoryNames(bundledSkillsPath);
  if (existsSync(bundledSkillsPath)) {
    if (bundledSkills.length > 0) {
      p.log.message(dim("  Bundled skills: " + bundledSkills.join(", ")));
    }
  }

  // If the user keeps their skills in ~/.config/opencode/skill, offer to sync the bundled set
  if (bundledSkills.length > 0) {
    const globalSkills = listDirectoryNames(skillsDir);
    const managedBundled = globalSkills.filter((name) =>
      existsSync(join(skillsDir, name, BUNDLED_SKILL_MARKER_FILENAME)),
    );
    const missingBundled = bundledSkills.filter(
      (name) => !globalSkills.includes(name),
    );

    if (missingBundled.length > 0 || managedBundled.length > 0) {
      // Always sync bundled skills - no prompt needed
      {
        const syncSpinner = p.spinner();
        syncSpinner.start("Syncing bundled skills...");
        try {
          const { installed, updated, skipped } = syncBundledSkillsToGlobal({
            bundledSkillsPath,
            globalSkillsPath: skillsDir,
            version: VERSION,
          });
          syncSpinner.stop("Bundled skills synced");

          if (installed.length > 0) {
            p.log.success("Installed: " + installed.join(", "));
          }
          if (updated.length > 0) {
            p.log.success("Updated: " + updated.join(", "));
          }
          if (skipped.length > 0) {
            p.log.message(
              dim(
                "Skipped (already exists, not managed): " + skipped.join(", "),
              ),
            );
          }
        } catch (error) {
          syncSpinner.stop("Could not sync bundled skills");
          p.log.warn(
            "Bundled skills are still available from the package via skills_list.",
          );
          p.log.message(
            dim(error instanceof Error ? error.message : String(error)),
          );
        }
      }
    }
  }

  return bundledSkills;

}

function updateAgentsFile(paths: InstallPaths, bundledSkills: string[]): void {
  const { configDir } = paths;

  // Always update AGENTS.md with skill awareness - no prompt needed
  const agentsPath = join(configDir, "AGENTS.md");
  if (existsSync(agentsPath)) {
    {
      const s = p.spinner();
      s.start("Updating AGENTS.md...");

      try {
        const bundledSkillsCsv =
          bundledSkills.length > 0
            ? bundledSkills.join(", ")
            : "cli-builder, learning-systems, skill-creator, swarm-coordination, system-design, testing-patterns";

        const result = updateAgentsMdFile({ agentsPath, bundledSkillsCsv });

        if (result.changed) {
          s.stop("AGENTS.md updated");
          p.log.success("Updated: " + agentsPath);
          if (result.backupPath) {
            p.log.message(dim("  Backup: " + result.backupPath));
          }
        } else {
          s.stop("AGENTS.md already up to date");
        }
      } catch (error) {
        s.stop("Could not update AGENTS.md");
        p.log.error(
          error instanceof Error ? error.message : "Unknown error updating file",
        );
      }
    }
  }
}

export async function setup(forceReinstall = false, nonInteractive = false) {
  console.clear();
  console.log(yellow(BANNER));
  console.log(getDecoratedBee());
  console.log();
  console.log(magenta("  " + getRandomMessage()));
  console.log();

  p.intro("opencode-swarm-plugin v" + VERSION);

  await ensureRuntime();
  await migrateLegacyDatabase();

  const paths = resolveInstallPaths();
  if (!(await handleExistingInstall(paths, forceReinstall))) {
    return;
  }

  await ensureDependencies(nonInteractive);
  await migrateLegacyProjectData(process.cwd());
  await removeLegacyMcpServer(paths.configDir);

  const models = await selectModels(nonInteractive);

  p.log.step("Setting up OpenCode integration...");
  const stats = writeOpenCodeConfig(paths, models);
  const bundledSkills = syncBundledSkills(paths);
  updateAgentsFile(paths, bundledSkills);

  // Show setup summary
  const totalFiles = stats.created + stats.updated + stats.unchanged;
  const summaryParts: string[] = [];
  if (stats.created > 0) summaryParts.push(`${stats.created} created`);
  if (stats.updated > 0) summaryParts.push(`${stats.updated} updated`);
  if (stats.unchanged > 0) summaryParts.push(`${stats.unchanged} unchanged`);
  
  p.log.message("");
  p.log.success(`Setup complete: ${totalFiles} files (${summaryParts.join(", ")})`);

  p.note(
    'cd your-project\nswarm init\nopencode\n/swarm "your task"\n\nSkills: Use skills_list to see available skills',
    "Next steps",
  );

  p.outro("Run 'swarm doctor' to verify installation.");
}
