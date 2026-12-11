import type { AlertRules, StorageSettings } from "@hookflare/shared";
import { eq, sql } from "drizzle-orm";
import type { ActiveAlert, OpenAlertRow } from "../../core/db/alerts";
import { settings } from "../../core/db/schema";
import { readSetting, STORAGE_SETTING } from "../../core/settings";
import type { Db, Deps } from "../../deps";

export const D1_LIMIT_BYTES = 10 * 1024 ** 3;
export const DEAD_CURSOR_KEY = "alerts.dead_cursor";
export const DEAD_CURSOR_LAG_MS = 10_000;
const NEWEST_IDS = 5;
export const DEAD_SCAN_LIMIT = 1_000;
export const DEAD_MAX_DESTINATIONS = 100;

export const FAILURES_QUIET_MS = 10 * 60_000;

function parseDetails(json: string): Record<string, unknown> {
	try {
		const v: unknown = JSON.parse(json);
		if (v && typeof v === "object" && !Array.isArray(v))
			return v as Record<string, unknown>;
	} catch {}
	return {};
}

export async function consecutiveFailures(
	db: Db,
	rules: AlertRules,
	open: OpenAlertRow[],
	now: number,
): Promise<ActiveAlert[]> {
	const rows = await db.all<{ id: string; project_id: string; n: number }>(sql`
		SELECT id, project_id, consecutive_failures AS n FROM destinations
		WHERE consecutive_failures >= ${rules.failure_threshold} AND status = 'active'`);
	const openCf = new Map(
		open
			.filter((o) => o.rule === "consecutive_failures")
			.map((o) => [o.resourceId, o]),
	);
	const active: ActiveAlert[] = rows.map((r) => {
		const prev = openCf.get(r.id);
		openCf.delete(r.id);
		return {
			rule: "consecutive_failures",
			resourceType: "destination",
			resourceId: r.id,
			projectId: r.project_id,
			details: { consecutive_failures: r.n },
			...(prev && "cleared_at" in parseDetails(prev.detailsJson)
				? { updateDetails: true }
				: {}),
		};
	});
	for (const o of openCf.values()) {
		const details = parseDetails(o.detailsJson);
		const clearedAt =
			typeof details.cleared_at === "number" ? details.cleared_at : null;
		if (clearedAt !== null && clearedAt <= now - FAILURES_QUIET_MS) continue;
		active.push({
			rule: "consecutive_failures",
			resourceType: "destination",
			resourceId: o.resourceId,
			projectId: o.projectId,
			details: clearedAt === null ? { ...details, cleared_at: now } : details,
			carryOver: true,
			...(clearedAt === null ? { updateDetails: true } : {}),
		});
	}
	return active;
}

export async function stuckPending(
	db: Db,
	rules: AlertRules,
	now: number,
): Promise<ActiveAlert[]> {
	const rows = await db.all<{
		destination_id: string;
		project_id: string;
		n: number;
		oldest: number;
	}>(sql`
		SELECT d.destination_id, dst.project_id, COUNT(*) AS n, MIN(d.created_at) AS oldest
		FROM deliveries d JOIN destinations dst ON dst.id = d.destination_id
		WHERE d.status IN ('pending', 'queued') AND d.created_at < ${now - rules.stuck_after_s * 1000}
			AND dst.status = 'active'
		GROUP BY d.destination_id`);
	return rows.map((r) => ({
		rule: "stuck_pending",
		resourceType: "destination",
		resourceId: r.destination_id,
		projectId: r.project_id,
		details: { stuck: r.n, oldest_created_at: r.oldest },
	}));
}

async function readDeadCursor(db: Db): Promise<number | null> {
	const row = await db
		.select()
		.from(settings)
		.where(eq(settings.key, DEAD_CURSOR_KEY))
		.get();
	if (!row) return null;
	const at = (JSON.parse(row.valueJson) as { at?: unknown }).at;
	return typeof at === "number" ? at : null;
}

export async function newDead(
	db: Db,
	rules: AlertRules,
	open: OpenAlertRow[],
	now: number,
) {
	const from = await readDeadCursor(db);
	let to = now - DEAD_CURSOR_LAG_MS;
	const active = new Map<string, ActiveAlert>();
	let moved = from === null;
	if (from !== null && to > from) {
		const scanned = await scanDead(db, from, to);
		to = scanned.to;
		moved = scanned.rows.length > 0;
		for (const r of scanned.rows) {
			const a = active.get(r.destination_id) ?? {
				rule: "new_dead" as const,
				resourceType: "destination" as const,
				resourceId: r.destination_id,
				projectId: r.project_id,
				details: {
					new_dead: 0,
					delivery_ids: [] as string[],
					last_dead_at: r.completed_at,
				},
			};
			const d = a.details as { new_dead: number; delivery_ids: string[] };
			d.new_dead++;
			if (d.delivery_ids.length < NEWEST_IDS) d.delivery_ids.push(r.id);
			active.set(r.destination_id, a);
		}
	}
	for (const o of open) {
		if (o.rule !== "new_dead" || active.has(o.resourceId)) continue;
		const details = JSON.parse(o.detailsJson) as { last_dead_at?: number };
		if (
			(details.last_dead_at ?? o.openedAt) >
			now - rules.dead_quiet_s * 1000
		) {
			active.set(o.resourceId, {
				rule: "new_dead",
				resourceType: "destination",
				resourceId: o.resourceId,
				projectId: o.projectId,
				details,
				carryOver: true,
			});
		}
	}
	return { active: [...active.values()], cursor: { from, to, moved } };
}

type DeadRow = {
	id: string;
	destination_id: string;
	project_id: string;
	completed_at: number;
};

const deadRows = (db: Db, where: ReturnType<typeof sql>, limit?: number) =>
	db.all<DeadRow>(sql`
		SELECT d.id, d.destination_id, dst.project_id, d.completed_at
		FROM deliveries d JOIN destinations dst ON dst.id = d.destination_id
		WHERE d.status = 'dead' AND ${where}
		ORDER BY d.completed_at ASC, d.id ASC
		${limit === undefined ? sql`` : sql`LIMIT ${limit}`}`);

export async function scanDead(
	db: Db,
	from: number,
	to: number,
): Promise<{ rows: DeadRow[]; to: number }> {
	const rows = await deadRows(
		db,
		sql`d.completed_at > ${from} AND d.completed_at <= ${to}`,
		DEAD_SCAN_LIMIT + 1,
	);
	let cut = Math.min(rows.length, DEAD_SCAN_LIMIT);
	const seen = new Set<string>();
	for (let i = 0; i < cut; i++) {
		if (seen.has(rows[i].destination_id)) continue;
		if (seen.size === DEAD_MAX_DESTINATIONS) {
			cut = i;
			break;
		}
		seen.add(rows[i].destination_id);
	}
	if (cut === rows.length) return { rows: rows.reverse(), to };
	const boundary = rows[cut].completed_at;
	const kept = rows.slice(0, cut).filter((r) => r.completed_at < boundary);
	if (kept.length > 0) return { rows: kept.reverse(), to: boundary - 1 };
	const tied = await deadRows(db, sql`d.completed_at = ${boundary}`);
	return { rows: tied.reverse(), to: boundary };
}

export function deadCursorStatement(db: Db, at: number, now: number) {
	return db
		.insert(settings)
		.values({
			key: DEAD_CURSOR_KEY,
			valueJson: JSON.stringify({ at }),
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: settings.key,
			set: {
				valueJson: sql`excluded.value_json`,
				updatedAt: sql`excluded.updated_at`,
			},
			setWhere: sql`coalesce(json_extract(${settings.valueJson}, '$.at'), -1) < ${at}`,
		});
}

export async function readD1SizeBytes(db: Db): Promise<number> {
	const r = (await db.run(sql`SELECT 1`)) as unknown as {
		meta: { size_after?: number };
	};
	return r.meta.size_after ?? 0;
}

export async function d1Storage(
	db: Db,
	rules: AlertRules,
	open: Pick<OpenAlertRow, "rule">[],
	sizeBytes?: number,
): Promise<ActiveAlert[]> {
	const size = sizeBytes ?? (await readD1SizeBytes(db));
	const pct = (size / D1_LIMIT_BYTES) * 100;
	const isOpen = open.some((o) => o.rule === "d1_storage");
	const threshold = isOpen ? rules.d1_warn_pct - 5 : rules.d1_warn_pct;
	if (pct < threshold) return [];
	return [
		{
			rule: "d1_storage",
			resourceType: "system",
			resourceId: "d1",
			projectId: null,
			details: { size_bytes: size, percent: Math.round(pct * 10) / 10 },
		},
	];
}

export type Evaluation = {
	active: ActiveAlert[];
	deadCursor: { from: number | null; to: number; moved: boolean };
};

export const ARCHIVE_STUCK_AFTER_MS = 48 * 3_600_000;

export async function archiveStuck(
	db: Db,
	now: number,
): Promise<ActiveAlert[]> {
	const rows = await db.all<{ id: string }>(sql`
		SELECT b.id FROM archive_batches b
		WHERE (b.status = 'failed' AND NOT EXISTS (
				SELECT 1 FROM archive_batches r
				WHERE r.kind = b.kind AND r.day = b.day AND r.created_at > b.created_at
					AND r.status IN ('verified', 'purged', 'expired')))
			OR (b.status = 'building' AND b.created_at < ${now - ARCHIVE_STUCK_AFTER_MS})
			OR (b.status = 'verified' AND b.verified_at < ${now - ARCHIVE_STUCK_AFTER_MS})
		ORDER BY b.created_at DESC LIMIT 20`);
	if (rows.length === 0) return [];
	return [
		{
			rule: "archive_stuck",
			resourceType: "system",
			resourceId: "archive",
			projectId: null,
			details: { batch_ids: rows.map((r) => r.id) },
		},
	];
}

export const BACKUP_STALE_AFTER_MS = 36 * 3_600_000;

export async function backupStale(
	deps: Pick<Deps, "db" | "now">,
	storage: StorageSettings,
): Promise<ActiveAlert[]> {
	if (!storage.backup_enabled) return [];
	const now = deps.now();
	const [latest] = await deps.db.all<{
		last_verified_at: number | null;
	}>(sql`
		SELECT MAX(finished_at) AS last_verified_at FROM backups WHERE status = 'verified'`);
	const lastVerifiedAt = latest?.last_verified_at ?? null;
	if (lastVerifiedAt !== null && lastVerifiedAt >= now - BACKUP_STALE_AFTER_MS)
		return [];
	if (lastVerifiedAt === null) {
		const rows = await deps.db.all<{ one: number }>(
			sql`SELECT 1 AS one FROM backups LIMIT 1`,
		);
		if (rows.length === 0) {
			const [since] = await deps.db.all<{ since: number | null }>(sql`
				SELECT COALESCE(
					(SELECT MIN(unixepoch(applied_at)) FROM d1_migrations
						WHERE name LIKE '0000\\_%' ESCAPE '\\'),
					(SELECT MAX(unixepoch(applied_at)) FROM d1_migrations)
				) AS since`);
			if (
				since?.since !== null &&
				since?.since !== undefined &&
				since.since * 1000 >= now - BACKUP_STALE_AFTER_MS
			)
				return [];
		}
	}
	return [
		{
			rule: "backup_stale",
			resourceType: "system",
			resourceId: "backup",
			projectId: null,
			details: { last_verified_at: lastVerifiedAt },
		},
	];
}

export async function evaluateRules(
	deps: Pick<Deps, "db" | "now">,
	rules: AlertRules,
	open: OpenAlertRow[],
): Promise<Evaluation> {
	const now = deps.now();
	const [cf, stuck, dead, d1, stuckArchive, staleBackup] = await Promise.all([
		consecutiveFailures(deps.db, rules, open, now),
		stuckPending(deps.db, rules, now),
		newDead(deps.db, rules, open, now),
		d1Storage(deps.db, rules, open),
		archiveStuck(deps.db, now),
		readSetting(deps.db, STORAGE_SETTING).then(({ value }) =>
			backupStale(deps, value),
		),
	]);
	return {
		active: [
			...cf,
			...stuck,
			...dead.active,
			...d1,
			...stuckArchive,
			...staleBackup,
		],
		deadCursor: dead.cursor,
	};
}
