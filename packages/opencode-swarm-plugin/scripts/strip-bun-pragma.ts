import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Bun's bundler stamps `// @bun` as the first line (after an optional shebang)
 * of every bundle it emits. Under Bun 1.3.8 that pragma makes the runtime
 * decode the whole file as Latin-1, so every non-ASCII string (emoji, accents)
 * comes out mojibake. Removing the marker restores UTF-8 while keeping the
 * bundle byte-for-byte identical otherwise.
 */
export function stripBunPragma(source: string): string {
  const [first, ...rest] = source.split("\n");
  if (first === "// @bun") {
    return rest.join("\n");
  }
  if (first.startsWith("#!") && rest[0] === "// @bun") {
    return [first, ...rest.slice(1)].join("\n");
  }
  return source;
}

/** Strips the pragma from one file, rewriting it only when it changes. */
export function stripFilePragma(path: string): boolean {
  const source = readFileSync(path, "utf8");
  const clean = stripBunPragma(source);
  if (clean === source) return false;
  writeFileSync(path, clean);
  return true;
}

/** Rewrites every bundle under `dir` that carries the pragma. Returns the count. */
export function stripBunPragmasIn(dir: string): number {
  let stripped = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      stripped += stripBunPragmasIn(path);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!path.endsWith(".js") && !path.endsWith(".cjs")) continue;
    if (stripFilePragma(path)) stripped += 1;
  }
  return stripped;
}
