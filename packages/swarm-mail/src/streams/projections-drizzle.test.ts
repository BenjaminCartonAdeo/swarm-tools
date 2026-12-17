import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";
import type { SwarmDb } from "../db/client.js";
import {
	agentsTable,
	evalRecordsTable,
	messageRecipientsTable,
	messagesTable,
	reservationsTable,
} from "../db/schema/streams.js";
import { createLibSQLAdapter } from "../libsql.js";
import { toDrizzleDb } from "../libsql.convenience.js";
import { createLibSQLStreamsSchema } from "./libsql-schema.js";
import {
	checkConflicts,
	getActiveReservations,
	getAgent,
	getAgents,
	getEvalRecords,
	getEvalStats,
	getInbox,
	getMessage,
	getThreadMessages,
	pathMatches,
} from "./projections-drizzle.js";

describe("pathMatches", () => {
	const cases: Array<[string, string, string, boolean]> = [
		["exact match", "src/a.ts", "src/a.ts", true],
		["brace ts alternative", "a.ts", "*.{ts,tsx}", true],
		["brace tsx alternative", "a.tsx", "*.{ts,tsx}", true],
		["brace misses js", "a.js", "*.{ts,tsx}", false],
		["brace with directory prefix", "src/a.tsx", "src/*.{ts,tsx}", true],
		["double-star nested", "src/auth/service.ts", "src/auth/**", true],
		["double-star deep", "src/auth/deep/service.ts", "src/auth/**", true],
		["double-star sibling prefix", "src/authx.ts", "src/auth/**", false],
		["double-star ts anywhere", "src/auth/deep/service.ts", "**/*.ts", true],
		["unmatched opening brace literal", "a.ts", "a{.ts", false],
	];

	test.each(cases)("%s", (_label, path, pattern, expected) => {
		expect(pathMatches(path, pattern)).toBe(expected);
	});
});

const PROJECT = "proj-test";
const OTHER_PROJECT = "proj-other";

type LibsqlAdapter = Awaited<ReturnType<typeof createLibSQLAdapter>>;

describe("Drizzle projections", () => {
	let db: LibsqlAdapter;
	let drizzle: SwarmDb;

	beforeAll(async () => {
		db = await createLibSQLAdapter({ url: ":memory:" });
		await createLibSQLStreamsSchema(db);
		drizzle = toDrizzleDb(db);
	});

	afterAll(async () => {
		await db.close();
	});

	beforeEach(async () => {
		await drizzle.delete(messageRecipientsTable);
		await drizzle.delete(messagesTable);
		await drizzle.delete(reservationsTable);
		await drizzle.delete(evalRecordsTable);
		await drizzle.delete(agentsTable);
	});

	describe("getAgents / getAgent", () => {
		test("getAgents orders by registered_at, filters by project and applies defaults", async () => {
			await drizzle.insert(agentsTable).values([
				{
					project_key: PROJECT,
					name: "Bob",
					program: null,
					model: null,
					task_description: null,
					registered_at: 200,
					last_active_at: 250,
				},
				{
					project_key: PROJECT,
					name: "Alice",
					program: "claude",
					model: "sonnet",
					task_description: "build",
					registered_at: 100,
					last_active_at: 110,
				},
				{
					project_key: OTHER_PROJECT,
					name: "Zed",
					program: "codex",
					model: "o3",
					task_description: null,
					registered_at: 50,
					last_active_at: 50,
				},
			]);

			const agents = await getAgents(PROJECT, undefined, db);

			expect(agents.map((a) => a.name)).toEqual(["Alice", "Bob"]);
			expect(agents[0]).toMatchObject({
				program: "claude",
				model: "sonnet",
				task_description: "build",
				registered_at: 100,
				last_active_at: 110,
			});
			expect(agents[1]).toMatchObject({
				program: "opencode",
				model: "unknown",
				task_description: null,
				registered_at: 200,
				last_active_at: 250,
			});
		});

		test("getAgent returns the matching agent or null", async () => {
			await drizzle.insert(agentsTable).values({
				project_key: PROJECT,
				name: "Alice",
				program: "opencode",
				model: null,
				task_description: null,
				registered_at: 10,
				last_active_at: 20,
			});

			const found = await getAgent(PROJECT, "Alice", undefined, db);
			expect(found).not.toBeNull();
			expect(found?.name).toBe("Alice");
			expect(found?.program).toBe("opencode");
			expect(found?.model).toBe("unknown");

			expect(await getAgent(PROJECT, "missing", undefined, db)).toBeNull();
			expect(await getAgent(OTHER_PROJECT, "Alice", undefined, db)).toBeNull();
		});
	});

	describe("getInbox", () => {
		const seedInbox = async () => {
			await drizzle.insert(messagesTable).values([
				{
					id: 1,
					project_key: PROJECT,
					from_agent: "Bob",
					subject: "urgent old",
					body: "body1",
					thread_id: "t1",
					importance: "urgent",
					ack_required: true,
					created_at: 100,
				},
				{
					id: 2,
					project_key: PROJECT,
					from_agent: "Bob",
					subject: "normal unread",
					body: "body2",
					thread_id: "t1",
					importance: "normal",
					ack_required: false,
					created_at: 200,
				},
				{
					id: 3,
					project_key: PROJECT,
					from_agent: "Carol",
					subject: "urgent unread",
					body: "body3",
					thread_id: null,
					importance: "urgent",
					ack_required: true,
					created_at: 300,
				},
				{
					id: 4,
					project_key: PROJECT,
					from_agent: "Bob",
					subject: "for other",
					body: "body4",
					thread_id: null,
					importance: "urgent",
					ack_required: false,
					created_at: 400,
				},
			]);
			await drizzle.insert(messageRecipientsTable).values([
				{ message_id: 1, agent_name: "Alice", read_at: 150, acked_at: 160 },
				{ message_id: 2, agent_name: "Alice", read_at: null, acked_at: null },
				{ message_id: 3, agent_name: "Alice", read_at: null, acked_at: null },
				{ message_id: 4, agent_name: "Bob", read_at: null, acked_at: null },
			]);
		};

		test("orders newest first, includes bodies and honours limit/urgentOnly/unreadOnly", async () => {
			await seedInbox();

			const inbox = await getInbox(PROJECT, "Alice", undefined, undefined, db);
			expect(inbox.map((m) => m.id)).toEqual([3, 2, 1]);
			expect(inbox.map((m) => m.body)).toEqual(["body3", "body2", "body1"]);
			expect(inbox[2]).toMatchObject({
				from_agent: "Bob",
				subject: "urgent old",
				thread_id: "t1",
				importance: "urgent",
				ack_required: true,
				created_at: 100,
				read_at: 150,
				acked_at: 160,
			});
			expect(inbox[1]).toMatchObject({
				importance: "normal",
				ack_required: false,
				read_at: null,
				acked_at: null,
			});

			const limited = await getInbox(PROJECT, "Alice", { limit: 2 }, undefined, db);
			expect(limited.map((m) => m.id)).toEqual([3, 2]);

			const urgent = await getInbox(PROJECT, "Alice", { urgentOnly: true }, undefined, db);
			expect(urgent.map((m) => m.id)).toEqual([3, 1]);

			const unread = await getInbox(PROJECT, "Alice", { unreadOnly: true }, undefined, db);
			expect(unread.map((m) => m.id)).toEqual([3, 2]);
		});

		test("omits bodies when includeBodies is false and accepts sinceTs", async () => {
			await seedInbox();

			const withoutBodies = await getInbox(
				PROJECT,
				"Alice",
				{ includeBodies: false },
				undefined,
				db,
			);
			expect(withoutBodies.map((m) => m.id)).toEqual([3, 2, 1]);
			for (const message of withoutBodies) {
				expect("body" in message).toBe(false);
			}

			// sinceTs "0" is older than every fixture, so the result is stable whether
			// or not the option is eventually applied as a lower bound.
			const withSince = await getInbox(
				PROJECT,
				"Alice",
				{ sinceTs: "0" },
				undefined,
				db,
			);
			expect(withSince.map((m) => m.id)).toEqual([3, 2, 1]);
		});
	});

	describe("getMessage", () => {
		test("returns full message, applies null fallbacks, and returns null when missing", async () => {
			await drizzle.insert(messagesTable).values([
				{
					id: 1,
					project_key: PROJECT,
					from_agent: "Bob",
					subject: "hello",
					body: "full body",
					thread_id: "t1",
					importance: "urgent",
					ack_required: true,
					created_at: 500,
				},
				{
					id: 2,
					project_key: PROJECT,
					from_agent: "Bob",
					subject: "nulls",
					body: "b",
					thread_id: null,
					importance: null,
					ack_required: null,
					created_at: 600,
				},
			]);

			const message = await getMessage(PROJECT, 1, undefined, db);
			expect(message).toEqual({
				id: 1,
				from_agent: "Bob",
				subject: "hello",
				body: "full body",
				thread_id: "t1",
				importance: "urgent",
				ack_required: true,
				created_at: 500,
			});

			const nulls = await getMessage(PROJECT, 2, undefined, db);
			expect(nulls?.importance).toBe("normal");
			expect(nulls?.ack_required).toBe(false);
			expect(nulls?.thread_id).toBeNull();

			expect(await getMessage(PROJECT, 999, undefined, db)).toBeNull();
			expect(await getMessage(OTHER_PROJECT, 1, undefined, db)).toBeNull();
		});
	});

	describe("getThreadMessages", () => {
		test("returns thread messages ordered by created_at and [] when none", async () => {
			await drizzle.insert(messagesTable).values([
				{
					id: 1,
					project_key: PROJECT,
					from_agent: "Bob",
					subject: "second",
					body: "b2",
					thread_id: "thread-1",
					importance: null,
					ack_required: null,
					created_at: 200,
				},
				{
					id: 2,
					project_key: PROJECT,
					from_agent: "Alice",
					subject: "first",
					body: "b1",
					thread_id: "thread-1",
					importance: "urgent",
					ack_required: true,
					created_at: 100,
				},
				{
					id: 3,
					project_key: PROJECT,
					from_agent: "Bob",
					subject: "other thread",
					body: "b3",
					thread_id: "thread-2",
					importance: "normal",
					ack_required: false,
					created_at: 150,
				},
				{
					id: 4,
					project_key: OTHER_PROJECT,
					from_agent: "Bob",
					subject: "other project",
					body: "b4",
					thread_id: "thread-1",
					importance: "normal",
					ack_required: false,
					created_at: 120,
				},
			]);

			const messages = await getThreadMessages(PROJECT, "thread-1", undefined, db);
			expect(messages.map((m) => m.id)).toEqual([2, 1]);
			expect(messages[0]).toEqual({
				id: 2,
				from_agent: "Alice",
				subject: "first",
				body: "b1",
				thread_id: "thread-1",
				importance: "urgent",
				ack_required: true,
				created_at: 100,
			});
			expect(messages[1]?.importance).toBe("normal");
			expect(messages[1]?.ack_required).toBe(false);

			expect(await getThreadMessages(PROJECT, "no-such-thread", undefined, db)).toEqual([]);
		});
	});

	describe("getActiveReservations", () => {
		test("excludes released/expired reservations, filters by agent and cleans expired rows", async () => {
			const now = Date.now();
			const future = now + 60_000;
			const past = now - 60_000;

			await drizzle.insert(reservationsTable).values([
				{
					id: 1,
					project_key: PROJECT,
					agent_name: "Alice",
					path_pattern: "src/a.ts",
					exclusive: true,
					reason: "work",
					created_at: 10,
					expires_at: future,
					released_at: null,
					lock_holder_id: "lh-1",
				},
				{
					id: 2,
					project_key: PROJECT,
					agent_name: "Bob",
					path_pattern: "src/b.ts",
					exclusive: false,
					reason: null,
					created_at: 20,
					expires_at: future,
					released_at: null,
					lock_holder_id: null,
				},
				{
					id: 3,
					project_key: PROJECT,
					agent_name: "Alice",
					path_pattern: "src/c.ts",
					exclusive: true,
					reason: "done",
					created_at: 30,
					expires_at: future,
					released_at: now - 1_000,
					lock_holder_id: null,
				},
				{
					id: 4,
					project_key: PROJECT,
					agent_name: "Carol",
					path_pattern: "src/d.ts",
					exclusive: true,
					reason: "stale",
					created_at: 40,
					expires_at: past,
					released_at: null,
					lock_holder_id: null,
				},
				{
					id: 5,
					project_key: OTHER_PROJECT,
					agent_name: "Alice",
					path_pattern: "src/e.ts",
					exclusive: true,
					reason: null,
					created_at: 50,
					expires_at: future,
					released_at: null,
					lock_holder_id: null,
				},
			]);

			const active = await getActiveReservations(PROJECT, undefined, undefined, db);
			expect(active.map((r) => r.id)).toEqual([1, 2]);
			expect(active[0]).toMatchObject({
				agent_name: "Alice",
				path_pattern: "src/a.ts",
				exclusive: true,
				reason: "work",
				lock_holder_id: "lh-1",
			});
			expect(active[1]).toMatchObject({
				agent_name: "Bob",
				exclusive: false,
				reason: null,
				lock_holder_id: null,
			});

			const aliceOnly = await getActiveReservations(PROJECT, undefined, "Alice", db);
			expect(aliceOnly.map((r) => r.id)).toEqual([1]);

			const rows = await drizzle.select().from(reservationsTable);
			const expired = rows.find((r) => r.id === 4);
			expect(expired?.released_at).not.toBeNull();
		});
	});

	describe("checkConflicts", () => {
		const seedConflictReservations = async () => {
			const future = Date.now() + 60_000;
			await drizzle.insert(reservationsTable).values([
				{
					id: 1,
					project_key: PROJECT,
					agent_name: "Alice",
					path_pattern: "src/owned.ts",
					exclusive: true,
					reason: null,
					created_at: 10,
					expires_at: future,
					released_at: null,
					lock_holder_id: null,
				},
				{
					id: 2,
					project_key: PROJECT,
					agent_name: "Bob",
					path_pattern: "src/auth/service.ts",
					exclusive: true,
					reason: null,
					created_at: 20,
					expires_at: future,
					released_at: null,
					lock_holder_id: null,
				},
				{
					id: 3,
					project_key: PROJECT,
					agent_name: "Bob",
					path_pattern: "*.{ts,tsx}",
					exclusive: true,
					reason: null,
					created_at: 30,
					expires_at: future,
					released_at: null,
					lock_holder_id: null,
				},
				{
					id: 4,
					project_key: PROJECT,
					agent_name: "Bob",
					path_pattern: "docs/**",
					exclusive: true,
					reason: null,
					created_at: 40,
					expires_at: future,
					released_at: null,
					lock_holder_id: null,
				},
				{
					id: 5,
					project_key: PROJECT,
					agent_name: "Carol",
					path_pattern: "src/shared.ts",
					exclusive: false,
					reason: null,
					created_at: 50,
					expires_at: future,
					released_at: null,
					lock_holder_id: null,
				},
			]);
		};

		test("ignores own reservations and non-exclusive reservations", async () => {
			await seedConflictReservations();

			expect(await checkConflicts(PROJECT, "Alice", ["src/owned.ts"], undefined, db)).toEqual([]);
			expect(await checkConflicts(PROJECT, "Alice", ["src/shared.ts"], undefined, db)).toEqual([]);
		});

		test("detects exact, brace and double-star conflicts and returns [] when no conflict", async () => {
			await seedConflictReservations();
			const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
			try {
				const exact = await checkConflicts(PROJECT, "Alice", ["src/auth/service.ts"], undefined, db);
				expect(exact).toEqual([
					{
						path: "src/auth/service.ts",
						holder: "Bob",
						pattern: "src/auth/service.ts",
						exclusive: true,
					},
				]);

				const braces = await checkConflicts(
					PROJECT,
					"Alice",
					["component.ts", "component.tsx"],
					undefined,
					db,
				);
				expect(braces).toEqual([
					{ path: "component.ts", holder: "Bob", pattern: "*.{ts,tsx}", exclusive: true },
					{ path: "component.tsx", holder: "Bob", pattern: "*.{ts,tsx}", exclusive: true },
				]);

				const globstar = await checkConflicts(
					PROJECT,
					"Alice",
					["docs/guide/intro.md"],
					undefined,
					db,
				);
				expect(globstar).toEqual([
					{
						path: "docs/guide/intro.md",
						holder: "Bob",
						pattern: "docs/**",
						exclusive: true,
					},
				]);

				expect(
					await checkConflicts(PROJECT, "Alice", ["src/unrelated.ts"], undefined, db),
				).toEqual([]);
				expect(warnSpy).toHaveBeenCalled();
			} finally {
				warnSpy.mockRestore();
			}
		});
	});

	describe("getEvalRecords / getEvalStats", () => {
		const seedEvalRecords = async () => {
			await drizzle.insert(evalRecordsTable).values([
				{
					id: "e1",
					project_key: PROJECT,
					task: "task one",
					context: "ctx",
					strategy: "file-based",
					epic_title: "Epic 1",
					subtasks: JSON.stringify([{ title: "sub", files: ["a.ts"] }]),
					outcomes: JSON.stringify([
						{
							bead_id: "b1",
							planned_files: ["a.ts"],
							actual_files: ["a.ts"],
							duration_ms: 1000,
							error_count: 0,
							retry_count: 0,
							success: true,
						},
					]),
					overall_success: true,
					total_duration_ms: 1000,
					total_errors: 0,
					human_accepted: true,
					human_modified: false,
					human_notes: "ok",
					file_overlap_count: 1,
					scope_accuracy: 0.9,
					time_balance_ratio: 1.1,
					created_at: 100,
					updated_at: 101,
				},
				{
					id: "e2",
					project_key: PROJECT,
					task: "task two",
					context: null,
					strategy: "feature-based",
					epic_title: "Epic 2",
					subtasks: JSON.stringify([{ title: "sub2", files: ["b.ts"], priority: 2 }]),
					outcomes: null,
					overall_success: false,
					total_duration_ms: 3000,
					total_errors: 2,
					human_accepted: null,
					human_modified: null,
					human_notes: null,
					file_overlap_count: null,
					scope_accuracy: null,
					time_balance_ratio: null,
					created_at: 200,
					updated_at: 201,
				},
				{
					id: "e3",
					project_key: PROJECT,
					task: "task three",
					context: null,
					strategy: "file-based",
					epic_title: "Epic 3",
					subtasks: JSON.stringify([]),
					outcomes: null,
					overall_success: null,
					total_duration_ms: null,
					total_errors: null,
					human_accepted: null,
					human_modified: null,
					human_notes: null,
					file_overlap_count: null,
					scope_accuracy: null,
					time_balance_ratio: null,
					created_at: 300,
					updated_at: 301,
				},
				{
					id: "e4",
					project_key: OTHER_PROJECT,
					task: "other project",
					context: null,
					strategy: "file-based",
					epic_title: "Other",
					subtasks: JSON.stringify([]),
					outcomes: null,
					overall_success: true,
					total_duration_ms: 500,
					total_errors: 0,
					human_accepted: null,
					human_modified: null,
					human_notes: null,
					file_overlap_count: null,
					scope_accuracy: null,
					time_balance_ratio: null,
					created_at: 400,
					updated_at: 401,
				},
			]);
		};

		test("getEvalRecords maps rows, filters by strategy and applies limit/offset", async () => {
			await seedEvalRecords();

			const all = await getEvalRecords(PROJECT, undefined, undefined, db);
			expect(all.map((r) => r.id)).toEqual(["e3", "e2", "e1"]);
			expect(all[2]).toEqual({
				id: "e1",
				project_key: PROJECT,
				task: "task one",
				context: "ctx",
				strategy: "file-based",
				epic_title: "Epic 1",
				subtasks: [{ title: "sub", files: ["a.ts"] }],
				outcomes: [
					{
						bead_id: "b1",
						planned_files: ["a.ts"],
						actual_files: ["a.ts"],
						duration_ms: 1000,
						error_count: 0,
						retry_count: 0,
						success: true,
					},
				],
				overall_success: true,
				total_duration_ms: 1000,
				total_errors: 0,
				human_accepted: true,
				// false is coerced to null by the projection's truthy mapping
				human_modified: null,
				human_notes: "ok",
				file_overlap_count: 1,
				scope_accuracy: 0.9,
				time_balance_ratio: 1.1,
				created_at: 100,
				updated_at: 101,
			});
			expect(all[1]?.overall_success).toBeNull();
			expect(all[1]?.outcomes).toBeUndefined();
			expect(all[1]?.human_accepted).toBeNull();
			expect(all[1]?.human_modified).toBeNull();
			expect(all[0]?.overall_success).toBeNull();
			expect(all[0]?.outcomes).toBeUndefined();

			const fileBased = await getEvalRecords(
				PROJECT,
				{ strategy: "file-based" },
				undefined,
				db,
			);
			expect(fileBased.map((r) => r.id)).toEqual(["e3", "e1"]);

			const limited = await getEvalRecords(PROJECT, { limit: 2 }, undefined, db);
			expect(limited.map((r) => r.id)).toEqual(["e3", "e2"]);

			const withOffset = await getEvalRecords(
				PROJECT,
				{ limit: 1, offset: 0 },
				undefined,
				db,
			);
			expect(withOffset.map((r) => r.id)).toEqual(["e3"]);
		});

		test("getEvalStats returns zeroed stats when no records exist", async () => {
			const stats = await getEvalStats("empty-project", undefined, db);
			expect(stats).toEqual({
				totalRecords: 0,
				successRate: 0,
				avgDurationMs: 0,
				byStrategy: {},
			});
		});

		test("getEvalStats aggregates success rate, average duration and strategy counts", async () => {
			await seedEvalRecords();

			const stats = await getEvalStats(PROJECT, undefined, db);
			expect(stats.totalRecords).toBe(3);
			expect(stats.successRate).toBeCloseTo(1 / 3);
			expect(stats.avgDurationMs).toBe(2000);
			expect(stats.byStrategy).toEqual({ "file-based": 2, "feature-based": 1 });
		});
	});
});
