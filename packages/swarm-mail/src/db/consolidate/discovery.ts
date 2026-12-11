/**
 * Database Consolidation — stray discovery
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { StrayDatabase } from "./types.js";

/**
 * Detect all stray databases in a project
 *
 * Searches for .db files in:
 * - .opencode/ (project root)
 * - .hive/ (legacy hive)
 * - packages/*\/.opencode/ (nested packages)
 *
 * Excludes:
 * - .migrated files
 * - .backup- files
 *
 * @param projectPath - Absolute path to project root
 * @returns List of detected stray databases
 *
 * @example
 * ```typescript
 * const strays = await detectStrayDatabases("/path/to/project");
 * console.log(`Found ${strays.length} stray databases`);
 * ```
 */
export async function detectStrayDatabases(
	projectPath: string,
): Promise<StrayDatabase[]> {
	const strays: StrayDatabase[] = [];

	// Check project root .opencode/
	const rootOpencodePath = join(projectPath, ".opencode");
	if (existsSync(rootOpencodePath)) {
		const files = readdirSync(rootOpencodePath);
		for (const file of files) {
			if (
				file.endsWith(".db") &&
				!file.includes(".migrated") &&
				!file.includes(".backup-")
			) {
				strays.push({
					path: join(rootOpencodePath, file),
					location: "project-root",
				});
			}
		}
	}

	// Check legacy .hive/
	const hivePath = join(projectPath, ".hive");
	if (existsSync(hivePath)) {
		const files = readdirSync(hivePath);
		for (const file of files) {
			if (
				file.endsWith(".db") &&
				!file.includes(".migrated") &&
				!file.includes(".backup-")
			) {
				strays.push({
					path: join(hivePath, file),
					location: "legacy-hive",
				});
			}
		}
	}

	// Check packages/*\/.opencode/
	const packagesPath = join(projectPath, "packages");
	if (existsSync(packagesPath)) {
		const packages = readdirSync(packagesPath);
		for (const pkg of packages) {
			const pkgOpencodePath = join(packagesPath, pkg, ".opencode");
			if (existsSync(pkgOpencodePath)) {
				const files = readdirSync(pkgOpencodePath);
				for (const file of files) {
					if (
						file.endsWith(".db") &&
						!file.includes(".migrated") &&
						!file.includes(".backup-")
					) {
						strays.push({
							path: join(pkgOpencodePath, file),
							location: "nested-package",
						});
					}
				}
			}
		}
	}

	return strays;
}
