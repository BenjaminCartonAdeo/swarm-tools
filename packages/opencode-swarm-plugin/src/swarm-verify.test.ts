/**
 * Path containment tests for the verification gate.
 *
 * The standalone verification path (`swarm_verify` tool, `runTestVerification`,
 * `runVerificationGate`) must never check or execute a test file that lives
 * outside the declared project root. Absolute paths, `..` traversal, symlink
 * escapes and non-directory roots must all fail closed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	runTestVerification,
	runVerificationGate,
	safeResolveWithinProject,
	swarm_verify,
} from "./swarm-verify";

let work: string;
let projectRoot: string;
let outsideDir: string;

beforeAll(() => {
	work = mkdtempSync(join(tmpdir(), "swarm-verify-contain-"));
	projectRoot = join(work, "project");
	outsideDir = join(work, "outside");
	mkdirSync(join(projectRoot, "src"), { recursive: true });
	mkdirSync(outsideDir, { recursive: true });
	writeFileSync(join(projectRoot, "package.json"), "{}");
	// An out-of-project test file that must never be picked up or executed.
	writeFileSync(
		join(outsideDir, "payload.test.ts"),
		'import { test } from "bun:test";\ntest("outside", () => {});\n',
	);
	// Symlink inside the project pointing at the outside directory.
	symlinkSync(outsideDir, join(projectRoot, "escape-link"));
	// A genuine in-project test file, used to prove we do not over-block.
	writeFileSync(
		join(projectRoot, "src", "good.test.ts"),
		'import { test } from "bun:test";\ntest("inside", () => {});\n',
	);
});

afterAll(() => {
	rmSync(work, { recursive: true, force: true });
});

describe("safeResolveWithinProject", () => {
	test("rejects absolute paths", () => {
		expect(safeResolveWithinProject(projectRoot, "/tmp/payload.test.ts")).toBeNull();
	});

	test("rejects traversal escapes", () => {
		expect(safeResolveWithinProject(projectRoot, "../outside/payload.test.ts")).toBeNull();
		expect(safeResolveWithinProject(projectRoot, "src/../../outside/payload.test.ts")).toBeNull();
	});

	test("rejects symlink escapes", () => {
		expect(safeResolveWithinProject(projectRoot, "escape-link/payload.test.ts")).toBeNull();
	});

	test("accepts paths inside the project", () => {
		expect(safeResolveWithinProject(projectRoot, "src/good.test.ts")).not.toBeNull();
	});

	test("rejects a project root that is not an existing directory", () => {
		expect(safeResolveWithinProject(join(work, "nope"), "a.ts")).toBeNull();
		expect(safeResolveWithinProject(join(projectRoot, "package.json"), "a.ts")).toBeNull();
	});

	test("rejects empty paths", () => {
		expect(safeResolveWithinProject(projectRoot, "")).toBeNull();
		expect(safeResolveWithinProject(projectRoot, "   ")).toBeNull();
	});
});

describe("runTestVerification containment", () => {
	test("rejects an absolute test path", async () => {
		const step = await runTestVerification(["/tmp/payload.test.ts"], projectRoot);
		expect(step.passed).toBe(false);
		expect(step.error).toContain("Unsafe path");
	});

	test("rejects a traversal test path", async () => {
		const step = await runTestVerification(["../outside/payload.test.ts"], projectRoot);
		expect(step.passed).toBe(false);
		expect(step.error).toContain("Unsafe path");
	});

	test("rejects a symlinked escape", async () => {
		const step = await runTestVerification(["escape-link/payload.test.ts"], projectRoot);
		expect(step.passed).toBe(false);
		expect(step.error).toContain("Unsafe path");
	});

	test("fails closed without a project root", async () => {
		const step = await runTestVerification(["src/good.test.ts"], undefined);
		expect(step.passed).toBe(false);
		expect(step.error).toContain("Project root is required");
	});

	test("fails closed when the project root is not a directory", async () => {
		const step = await runTestVerification(
			["src/good.test.ts"],
			join(projectRoot, "package.json"),
		);
		expect(step.passed).toBe(false);
		expect(step.error).toBeDefined();
	});

	test("still runs genuine in-project tests", async () => {
		const step = await runTestVerification(["src/good.ts"], projectRoot);
		expect(step.passed).toBe(true);
		expect(step.command).toContain("good.test.ts");
	});

	test("runs monorepo package tests from the package directory, not the guarded root", async () => {
		const monorepo = mkdtempSync(join(tmpdir(), "swarm-verify-monorepo-"));
		try {
			mkdirSync(join(monorepo, "packages", "pkg"), { recursive: true });
			writeFileSync(join(monorepo, "package.json"), '{"name":"root"}');
			writeFileSync(join(monorepo, "bunfig.toml"), '[test]\npreload = ["./guard.ts"]\n');
			writeFileSync(
				join(monorepo, "guard.ts"),
				'if (process.cwd() === import.meta.dir) {\n  console.error("root test run refused");\n  process.exit(1);\n}\n',
			);
			writeFileSync(join(monorepo, "packages", "pkg", "package.json"), '{"name":"pkg"}');
			writeFileSync(
				join(monorepo, "packages", "pkg", "sample.test.ts"),
				'import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n',
			);

			const step = await runTestVerification(["packages/pkg/sample.test.ts"], monorepo);

			expect(step.passed).toBe(true);
			expect(step.command).toContain("sample.test.ts");
		} finally {
			rmSync(monorepo, { recursive: true, force: true });
		}
	});

	test("falls back to the project root when no package.json exists", async () => {
		const bare = mkdtempSync(join(tmpdir(), "swarm-verify-nopkg-"));
		try {
			mkdirSync(join(bare, "src"), { recursive: true });
			writeFileSync(
				join(bare, "src", "fallback.test.ts"),
				'import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n',
			);

			const step = await runTestVerification(["src/fallback.ts"], bare);

			expect(step.passed).toBe(true);
			expect(step.exitCode).toBe(0);
			expect(step.command).toContain("fallback.test.ts");
			expect(step.command).not.toContain("(in ");
		} finally {
			rmSync(bare, { recursive: true, force: true });
		}
	});

	test("reports a failing package in a monorepo with truncated output and combined command", async () => {
		const monorepo = mkdtempSync(join(tmpdir(), "swarm-verify-failmono-"));
		try {
			mkdirSync(join(monorepo, "packages", "passing"), { recursive: true });
			mkdirSync(join(monorepo, "packages", "failing"), { recursive: true });
			writeFileSync(join(monorepo, "packages", "passing", "package.json"), '{"name":"passing"}');
			writeFileSync(join(monorepo, "packages", "failing", "package.json"), '{"name":"failing"}');
			writeFileSync(
				join(monorepo, "packages", "passing", "passing.test.ts"),
				'import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n',
			);
			writeFileSync(
				join(monorepo, "packages", "failing", "failing.test.ts"),
				'import { expect, test } from "bun:test";\ntest("booms", () => {\n  console.log("x".repeat(5000));\n  expect(1).toBe(2);\n});\n',
			);

			const step = await runTestVerification(
				["packages/passing/passing.test.ts", "packages/failing/failing.test.ts"],
				monorepo,
			);

			expect(step.passed).toBe(false);
			expect(step.exitCode).not.toBe(0);
			expect(step.command).toContain(" && ");
			expect(step.command).toContain("(in packages/passing)");
			expect(step.command).toContain("(in packages/failing)");
			expect(step.output).toBeDefined();
			expect(step.error).toBeDefined();
			expect(step.output!.length).toBeLessThanOrEqual(1000);
			expect(step.error!.length).toBeLessThanOrEqual(1000);
		} finally {
			rmSync(monorepo, { recursive: true, force: true });
		}
	});

	test("catches a test runner exception and skips instead of blocking", async () => {
		const originalDollar = Bun.$;
		try {
			(Bun as unknown as { $: unknown }).$ = () => {
				throw new Error("runner unavailable");
			};
			const step = await runTestVerification(["src/good.ts"], projectRoot);
			expect(step.skipped).toBe(true);
			expect(step.passed).toBe(true);
			expect(step.skipReason).toContain("Test runner failed: runner unavailable");
		} finally {
			(Bun as unknown as { $: unknown }).$ = originalDollar;
		}
	});
});

describe("runVerificationGate containment", () => {
	test("fails closed for an absolute path", async () => {
		const result = await runVerificationGate(["/tmp/payload.test.ts"], false, projectRoot);
		expect(result.passed).toBe(false);
		expect(result.blockers.join("\n")).toContain("Unsafe path");
	});

	test("fails closed for a traversal path", async () => {
		const result = await runVerificationGate(["../outside/payload.test.ts"], false, projectRoot);
		expect(result.passed).toBe(false);
		expect(result.blockers.join("\n")).toContain("Unsafe path");
	});

	test("fails closed without a project root", async () => {
		const result = await runVerificationGate(["src/good.test.ts"], false, undefined);
		expect(result.passed).toBe(false);
	});

	test("fails closed when the project root does not exist", async () => {
		const result = await runVerificationGate(
			["src/good.test.ts"],
			false,
			join(work, "does-not-exist"),
		);
		expect(result.passed).toBe(false);
	});
});

describe("swarm_verify tool containment", () => {
	test("does not execute absolute test paths", async () => {
		const raw = await swarm_verify.execute(
			{ files_touched: ["/tmp/payload.test.ts"], project_path: process.cwd() },
			{} as never,
		);
		const data = JSON.parse(String(raw)).data;
		expect(data.passed).toBe(false);
		expect(JSON.stringify(data)).toContain("Unsafe path");
	});

	test("does not execute traversal test paths", async () => {
		const raw = await swarm_verify.execute(
			{ files_touched: ["../outside/payload.test.ts"], project_path: process.cwd() },
			{} as never,
		);
		const data = JSON.parse(String(raw)).data;
		expect(data.passed).toBe(false);
	});

	test("rejects a non-directory project_path", async () => {
		const raw = await swarm_verify.execute(
			{ files_touched: ["src/good.test.ts"], project_path: join(projectRoot, "package.json") },
			{} as never,
		);
		const parsed = JSON.parse(String(raw));
		expect(parsed.data?.passed ?? false).toBe(false);
	});
});
