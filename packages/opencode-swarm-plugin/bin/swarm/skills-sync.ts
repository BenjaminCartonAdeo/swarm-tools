/**
 * swarm CLI bundled-skill syncing.
 *
 * Extracted from bin/swarm.ts during the CLI monolith split.
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "fs";
import { join } from "path";

// ============================================================================
// Skills Sync Utilities
// ============================================================================

export const BUNDLED_SKILL_MARKER_FILENAME = ".swarm-bundled-skill.json";

export function listDirectoryNames(dirPath: string): string[] {
  if (!existsSync(dirPath)) return [];
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

export function copyDirRecursiveSync(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  const entries = readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);

    if (entry.isDirectory()) {
      copyDirRecursiveSync(srcPath, destPath);
      continue;
    }

    if (entry.isFile()) {
      copyFileSync(srcPath, destPath);
      try {
        chmodSync(destPath, statSync(srcPath).mode);
      } catch {
        // Best effort
      }
    }
  }
}

export function writeBundledSkillMarker(
  skillDir: string,
  info: { version: string },
): void {
  const markerPath = join(skillDir, BUNDLED_SKILL_MARKER_FILENAME);
  writeFileSync(
    markerPath,
    JSON.stringify(
      {
        managed_by: "opencode-swarm-plugin",
        version: info.version,
        synced_at: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
}

export function syncBundledSkillsToGlobal({
  bundledSkillsPath,
  globalSkillsPath,
  version,
}: {
  bundledSkillsPath: string;
  globalSkillsPath: string;
  version: string;
}): { installed: string[]; updated: string[]; skipped: string[] } {
  const bundledSkills = listDirectoryNames(bundledSkillsPath);

  const installed: string[] = [];
  const updated: string[] = [];
  const skipped: string[] = [];

  for (const name of bundledSkills) {
    const srcSkillDir = join(bundledSkillsPath, name);
    const destSkillDir = join(globalSkillsPath, name);
    const markerPath = join(destSkillDir, BUNDLED_SKILL_MARKER_FILENAME);

    if (!existsSync(destSkillDir)) {
      copyDirRecursiveSync(srcSkillDir, destSkillDir);
      writeBundledSkillMarker(destSkillDir, { version });
      installed.push(name);
      continue;
    }

    // Only overwrite skills that we previously installed/managed
    if (existsSync(markerPath)) {
      rmSync(destSkillDir, { recursive: true, force: true });
      copyDirRecursiveSync(srcSkillDir, destSkillDir);
      writeBundledSkillMarker(destSkillDir, { version });
      updated.push(name);
      continue;
    }

    skipped.push(name);
  }

  return { installed, updated, skipped };
}
