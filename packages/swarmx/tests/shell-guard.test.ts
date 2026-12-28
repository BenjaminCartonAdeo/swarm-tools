/**
 * Task 29: the shell guard denies only real `swarm tool` invocations.
 *
 * Prose inside another command's quoted argument is not an invocation.
 */
import { describe, expect, test } from "bun:test";

import { isSwarmCliToolCommand } from "../src/index";
import { isBuildOrTestCommand } from "../src/hooks/shell-command";

const buildCommands: readonly string[] = [
  "mvn -pl packages/api test",
  "mvn verify",
  "./mvnw -pl core test",
  "bun test src/",
  "npm test -- --watch=false",
  "npm run build",
  "npm run typecheck",
  "pnpm test",
  "yarn build",
  "gradlew test",
  "go test ./...",
  "cargo build",
  "cargo check",
  'sh -c "bun test"',
];

const nonBuildCommands: readonly string[] = [
  'echo "bun test"',
  'git commit -m "mvn test"',
  "grep -rn 'npm test' .",
  "mvn help:effective-pom",
  "mvn --version",
  "bun install",
  "npm run lint",
  "bun run dev",
  "cat build.log",
];

describe("isBuildOrTestCommand", () => {
  for (const command of buildCommands) {
    test(`matches: ${command}`, () => {
      expect(isBuildOrTestCommand(command)).toBe(true);
    });
  }

  for (const command of nonBuildCommands) {
    test(`ignores: ${command}`, () => {
      expect(isBuildOrTestCommand(command)).toBe(false);
    });
  }
});

const denied: readonly string[] = [
  "swarm tool x",
  "FOO=1 swarm tool x",
  "bun x && swarm tool y",
  "echo $(swarm tool x)",
  'echo "$(swarm tool x)"',
  'sh -c "swarm tool x"',
  "bash -lc 'swarm tool x'",
  "echo `swarm tool x`",
  "./node_modules/.bin/swarm tool x",
  "/usr/local/bin/swarm tool x",
  "swarm tool --list | head",
  "first; swarm tool second",
];

const allowed: readonly string[] = [
  'grep -rn "swarm tool" docs/',
  'echo "swarm tool"',
  'git commit -m "fix swarm tool errors"',
  'bun test -t "swarm tool"',
  "cat swarm-tool.md",
  "echo 'swarm tool'",
  "swarm --version",
  "swarm tools x",
  "echo swarm",
];

describe("isSwarmCliToolCommand", () => {
  for (const command of denied) {
    test(`denies: ${command}`, () => {
      expect(isSwarmCliToolCommand(command)).toBe(true);
    });
  }

  for (const command of allowed) {
    test(`allows: ${command}`, () => {
      expect(isSwarmCliToolCommand(command)).toBe(false);
    });
  }
});
