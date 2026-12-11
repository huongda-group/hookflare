import { env } from "cloudflare:workers";
import * as shared from "@hookflare/shared";
import { getTableName, is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import * as db from "../../../src/core/db/schema";

const TABLES = [
	"settings",
	"projects",
	"destinations",
	"sources",
	"webhook_events",
	"deliveries",
	"delivery_attempts",
];

async function exec(sql: string, ...params: unknown[]) {
	return env.DB.prepare(sql)
		.bind(...params)
		.run();
}

async function insertProject(id: string, status = "active") {
	await exec(
		"INSERT INTO projects (id, name, status, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
		id,
		"P",
		status,
	);
}

describe("baseline migration", () => {
	it("backup_stale lookup uses the status+finished_at index", async () => {
		const { results } = await env.DB.prepare(
			"EXPLAIN QUERY PLAN SELECT MAX(finished_at) AS last_verified_at FROM backups WHERE status = 'verified'",
		).all<{ detail: string }>();
		expect(
			results.some((r) => r.detail.includes("backups_status_finished_idx")),
		).toBe(true);
	});

	it("creates every M1 table", async () => {
		const { results } = await env.DB.prepare(
			"SELECT name FROM sqlite_master WHERE type = 'table'",
		).all<{ name: string }>();
		const names = results.map((r) => r.name);
		for (const t of TABLES) {
			expect(names).toContain(t);
		}
	});

	it("creates settings in the single init migration", () => {
		const sql = env.TEST_MIGRATIONS[0]?.queries.join("\n") ?? "";
		expect(sql).toMatch(/CREATE TABLE [`"]?settings/i);
	});

	it("rejects enum values outside the CHECK list", async () => {
		await expect(insertProject("prj_bad", "archived")).rejects.toThrow(
			/CHECK constraint failed/,
		);
	});

	it("requires secret_enc to be NULL exactly when auth_type is none", async () => {
		await insertProject("prj_chk");
		await exec(
			"INSERT INTO destinations (id, project_id, name, url, status, signing_secret_enc, created_at, updated_at) VALUES ('dst_chk', 'prj_chk', 'D', 'https://example.com', 'active', 'x', 1, 1)",
		);
		const insertSource = (
			id: string,
			authType: string,
			secret: string | null,
		) =>
			exec(
				"INSERT INTO sources (id, project_id, destination_id, name, status, auth_type, auth_config, secret_enc, event_id_from, created_at, updated_at) VALUES (?, 'prj_chk', 'dst_chk', 'S', 'active', ?, '{}', ?, 'none', 1, 1)",
				id,
				authType,
				secret,
			);
		await expect(insertSource("src_a", "none", "x")).rejects.toThrow(/CHECK/);
		await expect(insertSource("src_b", "hmac", null)).rejects.toThrow(/CHECK/);
		await expect(insertSource("src_c", "none", null)).resolves.toBeDefined();
	});

	it("requires event_id_selector exactly when event_id_from is not none", async () => {
		await insertProject("prj_eid");
		await exec(
			"INSERT INTO destinations (id, project_id, name, url, status, signing_secret_enc, created_at, updated_at) VALUES ('dst_eid', 'prj_eid', 'D', 'https://example.com', 'active', 'x', 1, 1)",
		);
		await expect(
			exec(
				"INSERT INTO sources (id, project_id, destination_id, name, status, auth_type, auth_config, event_id_from, event_id_selector, created_at, updated_at) VALUES ('src_e', 'prj_eid', 'dst_eid', 'S', 'active', 'none', '{}', 'header', NULL, 1, 1)",
			),
		).rejects.toThrow(/CHECK/);
	});

	it("enforces foreign keys", async () => {
		await expect(
			exec(
				"INSERT INTO destinations (id, project_id, name, url, status, signing_secret_enc, created_at, updated_at) VALUES ('dst_fk', 'prj_missing', 'D', 'https://example.com', 'active', 'x', 1, 1)",
			),
		).rejects.toThrow(/FOREIGN KEY/);
	});

	it("enforces one attempt number per delivery", async () => {
		const { results } = await env.DB.prepare(
			"SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'delivery_attempts'",
		).all<{ sql: string | null }>();
		expect(results.some((r) => /UNIQUE/i.test(r.sql ?? ""))).toBe(true);
	});
});

describe("enum parity between the DB schema and @hookflare/shared", () => {
	it("uses the same values", () => {
		expect(shared.PROJECT_STATUSES).toEqual(db.PROJECT_STATUSES);
		expect(shared.SOURCE_STATUSES).toEqual(db.SOURCE_STATUSES);
		expect(shared.AUTH_TYPES).toEqual(db.AUTH_TYPES);
		expect(shared.EVENT_ID_FROM).toEqual(db.EVENT_ID_FROM);
	});
});

describe("drizzle schema matches the migrated foreign keys", () => {
	const tables = Object.values(db).filter((v) => is(v, SQLiteTable));

	it("declares every foreign key the migrations create, with the same target", async () => {
		for (const table of tables) {
			const config = getTableConfig(table);
			const declared = config.foreignKeys
				.map((fk) => {
					const ref = fk.reference();
					return {
						from: ref.columns.map((c) => c.name).join(","),
						table: getTableName(ref.foreignTable),
						to: ref.foreignColumns.map((c) => c.name).join(","),
						onDelete: (fk.onDelete ?? "no action").toUpperCase(),
					};
				})
				.sort((a, b) => a.from.localeCompare(b.from));
			const { results } = await env.DB.prepare(
				`SELECT "from", "table", "to", on_delete AS onDelete FROM pragma_foreign_key_list('${config.name}')`,
			).all<{ from: string; table: string; to: string; onDelete: string }>();
			const migrated = results
				.map((r) => ({ ...r, onDelete: r.onDelete.toUpperCase() }))
				.sort((a, b) => a.from.localeCompare(b.from));
			expect(declared, config.name).toEqual(migrated);
		}
	});
});

describe("blob column driver mapping", () => {
	it("decodes every BLOB shape D1 may return to the same Uint8Array", () => {
		const col = db.webhookEvents.bodyInline;
		const want = new Uint8Array([1, 2, 255]);
		const asView = col.mapFromDriverValue(want);
		expect(asView).toBe(want);
		expect(col.mapFromDriverValue([1, 2, 255])).toEqual(want);
		expect(col.mapFromDriverValue(want.slice().buffer)).toEqual(want);
		expect(col.mapToDriverValue(want)).toBe(want);
	});
});
