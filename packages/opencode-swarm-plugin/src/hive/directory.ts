/**
 * Hive directory management.
 *
 * Split out of src/hive.ts during the hive monolith split.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Ensure .hive directory exists
 * 
 * Creates .hive directory if it doesn't exist. This is idempotent
 * and safe to call multiple times.
 * 
 * @param projectPath - Absolute path to the project root
 */
export function ensureHiveDirectory(projectPath: string): void {
  const hiveDir = join(projectPath, ".hive");
  
  if (!existsSync(hiveDir)) {
    const { mkdirSync } = require("node:fs");
    mkdirSync(hiveDir, { recursive: true });
  }
}
