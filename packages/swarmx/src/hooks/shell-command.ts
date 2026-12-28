/**
 * Quote-aware shell command classification for the permission hook.
 */

/**
 * True only when `swarm` is invoked as a command word (bare or as a path)
 * followed by `tool`, or inside the payload of `sh|bash|zsh -c`.
 *
 * A mention inside the quoted argument of another command — `grep "swarm tool"`,
 * `git commit -m "fix swarm tool"` — is prose, not an invocation, and is allowed.
 */
export function isSwarmCliToolCommand(command: string): boolean {
  const { commands, nested } = tokenizeShellCommands(command);
  if (commands.some(isSwarmToolCommandWords)) return true;
  return nested.some(isSwarmCliToolCommand);
}

const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

function isSwarmToolCommandWords(words: readonly string[]): boolean {
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] ?? "")) index += 1;
  const executable = words[index];
  if (executable === undefined) return false;
  const name = executable.split("/").at(-1) ?? "";
  if (SHELL_NAMES.has(name)) {
    const payload = shellPayload(words, index);
    if (payload !== undefined && isSwarmCliToolCommand(payload)) return true;
  }
  return name === "swarm" && words[index + 1] === "tool";
}

/** `sh -c <payload>` (also `-lc`, `-ec`): the next word is a shell script. */
function shellPayload(words: readonly string[], index: number): string | undefined {
  for (let cursor = index + 1; cursor < words.length; cursor += 1) {
    const word = words[cursor] ?? "";
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(word)) return words[cursor + 1];
    if (!word.startsWith("-")) return undefined;
  }
  return undefined;
}

interface ShellScan {
  readonly commands: readonly (readonly string[])[];
  readonly nested: readonly string[];
}

/**
 * Small quote-aware tokenizer.
 *
 * Splits the source into simple commands on `;`, `&&`, `||`, `|`, newlines and
 * grouping parentheses, strips quoting, and keeps `$(…)` / backtick payloads in
 * `nested` so they can be scanned recursively. Quoted text stays one word, which
 * is what distinguishes `echo "swarm tool"` from an actual invocation.
 */
function tokenizeShellCommands(source: string): ShellScan {
  const commands: string[][] = [];
  const nested: string[] = [];
  let words: string[] = [];
  let current = "";
  let hasCurrent = false;
  let quote: "'" | '"' | null = null;
  let index = 0;

  const flushWord = (): void => {
    if (!hasCurrent) return;
    words.push(current);
    current = "";
    hasCurrent = false;
  };
  const flushCommand = (): void => {
    flushWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };

  while (index < source.length) {
    const character = source[index] ?? "";
    if (quote === "'") {
      if (character === "'") quote = null;
      else {
        current += character;
        hasCurrent = true;
      }
      index += 1;
      continue;
    }
    if (quote === '"') {
      if (character === '"') {
        quote = null;
        index += 1;
        continue;
      }
      if (character === "\\" && index + 1 < source.length) {
        current += source[index + 1] ?? "";
        hasCurrent = true;
        index += 2;
        continue;
      }
      if (character === "$" && source[index + 1] === "(") {
        const end = closingParen(source, index + 1);
        nested.push(source.slice(index + 2, end));
        index = end + 1;
        continue;
      }
      if (character === "`") {
        const end = closingBacktick(source, index + 1);
        nested.push(source.slice(index + 1, end));
        index = end + 1;
        continue;
      }
      current += character;
      hasCurrent = true;
      index += 1;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      hasCurrent = true;
      index += 1;
      continue;
    }
    if (character === "\\") {
      if (index + 1 < source.length) {
        current += source[index + 1] ?? "";
        hasCurrent = true;
        index += 2;
      } else {
        index += 1;
      }
      continue;
    }
    if (character === "$" && source[index + 1] === "(") {
      const end = closingParen(source, index + 1);
      nested.push(source.slice(index + 2, end));
      index = end + 1;
      continue;
    }
    if (character === "`") {
      const end = closingBacktick(source, index + 1);
      nested.push(source.slice(index + 1, end));
      index = end + 1;
      continue;
    }
    if (character === ";" || character === "\n" || character === "\r") {
      flushCommand();
      index += 1;
      continue;
    }
    if (character === "|") {
      flushCommand();
      index += source[index + 1] === "|" ? 2 : 1;
      continue;
    }
    if (character === "&") {
      flushCommand();
      index += source[index + 1] === "&" ? 2 : 1;
      continue;
    }
    if (character === "(" || character === ")") {
      flushCommand();
      index += 1;
      continue;
    }
    if (character === " " || character === "\t") {
      flushWord();
      index += 1;
      continue;
    }
    current += character;
    hasCurrent = true;
    index += 1;
  }
  flushCommand();
  return { commands, nested };
}

function closingParen(source: string, openIndex: number): number {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let index = openIndex; index < source.length; index += 1) {
    const character = source[index] ?? "";
    if (quote !== null) {
      if (character === "\\" && quote === '"') index += 1;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (character === "\\") index += 1;
    else if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return source.length - 1;
}

function closingBacktick(source: string, startIndex: number): number {
  for (let index = startIndex; index < source.length; index += 1) {
    if (source[index] === "\\") index += 1;
    else if (source[index] === "`") return index;
  }
  return source.length - 1;
}

const MVN_PHASES = new Set(["test", "compile", "package", "verify", "install", "integration-test"]);
const GRADLE_TASKS = new Set(["test", "build", "check"]);
const SCRIPT_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const SCRIPT_NAMES = new Set(["test", "build", "typecheck", "check"]);
const GO_CARGO = new Set(["go", "cargo"]);

function classifyExecutable(name: string, rest: readonly string[]): boolean {
  if (name === "mvn" || name === "mvnw") {
    return rest.some((word) => MVN_PHASES.has(word));
  }
  if (name === "gradle" || name === "gradlew") {
    return rest.some((word) => GRADLE_TASKS.has(word));
  }
  if (SCRIPT_RUNNERS.has(name)) {
    const [subcommand, script] = rest;
    if (subcommand !== undefined && SCRIPT_NAMES.has(subcommand)) return true;
    return subcommand === "run" && script !== undefined && SCRIPT_NAMES.has(script);
  }
  if (GO_CARGO.has(name)) {
    return rest[0] !== undefined && SCRIPT_NAMES.has(rest[0]);
  }
  return false;
}

function wordsStartBuildOrTest(words: readonly string[]): boolean {
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] ?? "")) index += 1;
  const executable = words[index];
  if (executable === undefined) return false;
  const name = (executable.split("/").at(-1) ?? "").toLowerCase();
  if (SHELL_NAMES.has(name)) {
    const payload = shellPayload(words, index);
    return payload !== undefined && isBuildOrTestCommand(payload);
  }
  const rest = words.slice(index + 1).map((word) => word.toLowerCase());
  return classifyExecutable(name, rest);
}

/** True for build/test invocations, which serialise on the project build lock. */
export function isBuildOrTestCommand(command: string): boolean {
  const { commands, nested } = tokenizeShellCommands(command);
  if (commands.some(wordsStartBuildOrTest)) return true;
  return nested.some(isBuildOrTestCommand);
}
