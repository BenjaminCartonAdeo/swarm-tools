/**
 * swarm CLI file operation helpers.
 *
 * Extracted from bin/swarm.ts during the CLI monolith split.
 */
import * as p from "@clack/prompts";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { dim } from "./ui.js";

// ============================================================================
// File Operation Helpers
// ============================================================================

export type FileStatus = "created" | "updated" | "unchanged";

export interface FileStats {
  created: number;
  updated: number;
  unchanged: number;
}

/**
 * Write a file with status logging (created/updated/unchanged)
 * @param path - File path to write
 * @param content - Content to write
 * @param label - Label for logging (e.g., "Plugin", "Command")
 * @returns Status of the operation
 */
export function writeFileWithStatus(path: string, content: string, label: string): FileStatus {
  const exists = existsSync(path);
  
  if (exists) {
    const current = readFileSync(path, "utf-8");
    if (current === content) {
      p.log.message(dim(`  ${label}: ${path} (unchanged)`));
      return "unchanged";
    }
  }
  
  writeFileSync(path, content);
  const status: FileStatus = exists ? "updated" : "created";
  p.log.success(`${label}: ${path} (${status})`);
  return status;
}

/**
 * Create a directory with logging
 * @param path - Directory path to create
 * @returns true if created, false if already exists
 */
export function mkdirWithStatus(path: string): boolean {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true });
    p.log.message(dim(`  Created directory: ${path}`));
    return true;
  }
  return false;
}

/**
 * Remove a file with logging
 * @param path - File path to remove
 * @param label - Label for logging
 */
export function rmWithStatus(path: string, label: string): void {
  if (existsSync(path)) {
    rmSync(path);
    p.log.message(dim(`  Removed ${label}: ${path}`));
  }
}
