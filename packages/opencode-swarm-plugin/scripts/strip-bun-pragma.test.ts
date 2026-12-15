import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stripBunPragma, stripBunPragmasIn } from "./strip-bun-pragma";

describe("stripBunPragma", () => {
  test("removes the pragma Bun emits under a shebang", () => {
    const input = "#!/usr/bin/env bun\n// @bun\nconsole.log('hi');\n";
    expect(stripBunPragma(input)).toBe("#!/usr/bin/env bun\nconsole.log('hi');\n");
  });

  test("removes the pragma when it is the first line", () => {
    const input = "// @bun\nconst x = 1;\n";
    expect(stripBunPragma(input)).toBe("const x = 1;\n");
  });

  test("leaves a bundle without the pragma untouched", () => {
    const input = "#!/usr/bin/env node\nimport x from 'y';\n";
    expect(stripBunPragma(input)).toBe(input);
  });

  test("does not touch a pragma mention below the header", () => {
    const input = "const doc = '// @bun';\n";
    expect(stripBunPragma(input)).toBe(input);
  });

  test("keeps non-ASCII text intact", () => {
    const input = "#!/usr/bin/env bun\n// @bun\nconst emoji = '⚠️';\n";
    expect(stripBunPragma(input)).toBe("#!/usr/bin/env bun\nconst emoji = '⚠️';\n");
  });
});

describe("stripBunPragmasIn", () => {
  test("rewrites bundles recursively and reports the count", () => {
    const root = mkdtempSync(join(tmpdir(), "strip-bun-"));
    try {
      mkdirSync(join(root, "bin"));
      writeFileSync(join(root, "bin", "cli.js"), "#!/usr/bin/env bun\n// @bun\nlet a = 'é';\n");
      writeFileSync(join(root, "lib.js"), "// @bun\nlet b = '⚠️';\n");
      writeFileSync(join(root, "clean.js"), "let c = 1;\n");
      writeFileSync(join(root, "notes.txt"), "// @bun\n");

      expect(stripBunPragmasIn(root)).toBe(2);
      expect(readFileSync(join(root, "bin", "cli.js"), "utf8")).toBe("#!/usr/bin/env bun\nlet a = 'é';\n");
      expect(readFileSync(join(root, "lib.js"), "utf8")).toBe("let b = '⚠️';\n");
      expect(readFileSync(join(root, "clean.js"), "utf8")).toBe("let c = 1;\n");
      expect(readFileSync(join(root, "notes.txt"), "utf8")).toBe("// @bun\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
