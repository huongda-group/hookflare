import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { testDeps } from "./helpers/deps";
import { seedDelivery, seedPipeline } from "./helpers/seed";

async function columns(table: string) {
	return (
		await env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()
	).results.map((c) => c.name);
}

async function indexNames(table: string) {
	return (
		await env.DB.prepare(
			"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name",
		)
			.bind(table)
			.all<{ name: string }>()
	).results.map((r) => r.name);
}

describe("baseline migration", () => {
	it("initializes a fresh database with a single baseline migration", () => {
		expect(env.TEST_MIGRATIONS.map((m) => m.name)).toEqual([
			"0000_baseline.sql",
			"0001_foamy_ezekiel.sql",
			"0002_long_mephisto.sql",
			"0003_thin_elektra.sql",
		]);
	});

	it("creates users with provider-bound SSO columns", async () => {
		const userCols = await columns("users");
		expect(userCols).toContain("sso_provider_id");
		expect(userCols).toContain("sso_subject");
		expect(userCols).toContain("sso_email");
		expect(userCols).not.toContain("sso_issuer");
	});

	it("creates sso_providers with the expected columns and indexes", async () => {
		expect(await columns("sso_providers")).toEqual([
			"id",
			"name",
			"issuer",
			"client_id",
			"client_secret_enc",
			"client_secret_fingerprint",
			"enabled",
			"created_at",
			"updated_at",
		]);
		expect(await indexNames("sso_providers")).toEqual(
			expect.arrayContaining([
				"sso_providers_issuer_uq",
				"sso_providers_name_uq",
			]),
		);
	});

	it("indexes SSO identity by provider without a standalone email unique index", async () => {
		expect(await indexNames("users")).toContain("users_sso_identity_uq");
		expect(await indexNames("users")).not.toContain("users_sso_email_uq");
	});

	it("creates projects without a slug column", async () => {
		expect(await columns("projects")).toEqual([
			"id",
			"name",
			"status",
			"created_at",
			"updated_at",
		]);
	});

	it("rejects a second event with the same provider event id", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		await seedDelivery(deps, p, { event: { providerEventId: "dup" } });
		const dupErr = await seedDelivery(deps, p, {
			event: { providerEventId: "dup" },
		}).then(
			() => null,
			(e) => e as Error,
		);
		expect(dupErr).not.toBeNull();
		expect(String(dupErr?.cause ?? dupErr)).toMatch(/UNIQUE/);
	});

	it("allows many events without a provider event id", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		await seedDelivery(deps, p);
		await expect(seedDelivery(deps, p)).resolves.toBeDefined();
	});

	it("creates the admin tables and rotation columns", async () => {
		const tables = await env.DB.prepare(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('users','audit_logs','test_deliveries') ORDER BY name",
		).all<{ name: string }>();
		expect(tables.results.map((r) => r.name)).toEqual([
			"audit_logs",
			"test_deliveries",
			"users",
		]);
		expect(await columns("sources")).toEqual(
			expect.arrayContaining(["secret_prev_enc", "secret_prev_expires_at"]),
		);
		expect(await columns("destinations")).toEqual(
			expect.arrayContaining([
				"signing_secret_prev_enc",
				"signing_secret_prev_expires_at",
				"max_in_flight",
				"rate_limit_per_s",
				"consecutive_failures",
			]),
		);
		expect(await indexNames("deliveries")).toContain(
			"deliveries_status_completed_idx",
		);
	});

	it("rejects an unknown role", async () => {
		await expect(
			env.DB.prepare(
				"INSERT INTO users (username, role, created_at, updated_at) VALUES ('x@example.com', 'root', 1, 1)",
			).run(),
		).rejects.toThrow(/CHECK/);
	});

	it("upserts stats_hourly on the composite primary key", async () => {
		const stmt = `INSERT INTO stats_hourly (hour, project_id, source_id, destination_id, received)
			VALUES (0, 'prj_m', 'src_m', 'dst_m', 1)
			ON CONFLICT (hour, project_id, source_id, destination_id) DO UPDATE SET received = received + excluded.received`;
		await env.DB.prepare(stmt).run();
		await env.DB.prepare(stmt).run();
		const row = await env.DB.prepare(
			"SELECT received, delivered FROM stats_hourly WHERE project_id = 'prj_m'",
		).first();
		expect(row).toEqual({ received: 2, delivered: 0 });
		expect(await indexNames("webhook_events")).toContain(
			"webhook_events_received_idx",
		);
		expect(await indexNames("delivery_attempts")).toContain(
			"delivery_attempts_started_idx",
		);
	});

	it("allows one open alert per key but many resolved ones", async () => {
		const ins = (id: string, status: string) =>
			env.DB.prepare(
				"INSERT INTO alerts (id, rule, resource_type, resource_id, status, opened_at) VALUES (?, 'new_dead', 'destination', 'dst_mig', ?, 1)",
			)
				.bind(id, status)
				.run();
		await ins("alr_mig1", "resolved");
		await ins("alr_mig2", "resolved");
		await ins("alr_mig3", "open");
		await expect(ins("alr_mig4", "open")).rejects.toThrow(/UNIQUE/);
	});

	it("creates the archive tables and the archive mark", async () => {
		expect(await columns("archive_batches")).not.toEqual([]);
		expect(await columns("webhook_events")).toContain("archive_batch_id");
		expect(await indexNames("webhook_events")).toContain(
			"webhook_events_archive_mark_idx",
		);
	});

	it("creates backups with status+finished_at and started_at indexes", async () => {
		const names = await indexNames("backups");
		expect(names).toEqual(
			expect.arrayContaining([
				"backups_status_finished_idx",
				"backups_started_at_idx",
			]),
		);
		expect(names).not.toContain("backups_status_idx");
	});
});

describe("baseline auth schema", () => {
	it("creates user identity, credential, and actor columns", async () => {
		const userCols = await columns("users");
		expect(userCols).toEqual(
			expect.arrayContaining([
				"username",
				"password_hash",
				"password_changed_at",
			]),
		);
		expect(userCols).not.toContain("email");
		expect(await columns("audit_logs")).toContain("actor");
		expect(await columns("audit_logs")).not.toContain("actor_email");
		expect(await columns("test_deliveries")).toContain("actor");
		expect(await columns("test_deliveries")).not.toContain("actor_email");
	});

	it("creates sessions with its indexes", async () => {
		expect(await columns("sessions")).toEqual([
			"id_hash",
			"username",
			"created_at",
			"last_seen_at",
			"expires_at",
		]);
		expect(await indexNames("sessions")).toEqual(
			expect.arrayContaining(["sessions_username_idx", "sessions_expires_idx"]),
		);
	});

	it("creates api_tokens with the username index", async () => {
		expect(await columns("api_tokens")).toEqual([
			"id",
			"token_hash",
			"username",
			"name",
			"created_at",
			"expires_at",
			"last_used_at",
			"revoked_at",
		]);
		expect(await indexNames("api_tokens")).toContain("api_tokens_username_idx");
	});

	it("cascades sessions when the user is deleted", async () => {
		await env.DB.prepare(
			"INSERT INTO users (username, role, created_at, updated_at, password_hash) VALUES ('casc@x.io', 'admin', 1, 1, 'hash')",
		).run();
		await env.DB.prepare(
			"INSERT INTO sessions (id_hash, username, created_at, last_seen_at, expires_at) VALUES ('sess_casc', 'casc@x.io', 1, 1, 9999999999999)",
		).run();
		await env.DB.prepare(
			"DELETE FROM users WHERE username = 'casc@x.io'",
		).run();
		const row = await env.DB.prepare(
			"SELECT count(*) AS n FROM sessions WHERE username = 'casc@x.io'",
		).first<{ n: number }>();
		expect(row?.n).toBe(0);
	});

	it("rejects two api tokens with the same hash", async () => {
		await env.DB.prepare(
			"INSERT INTO users (username, role, created_at, updated_at, password_hash) VALUES ('tok@x.io', 'admin', 1, 1, 'hash')",
		).run();
		const ins = (id: string) =>
			env.DB.prepare(
				"INSERT INTO api_tokens (id, token_hash, username, name, created_at) VALUES (?, 'same-hash', 'tok@x.io', 'k', 1)",
			)
				.bind(id)
				.run();
		await ins("tok_1");
		await expect(ins("tok_2")).rejects.toThrow(/UNIQUE/);
	});
});
