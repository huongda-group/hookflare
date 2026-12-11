import { count, eq } from "drizzle-orm";
import { settings, statsHourly } from "../core/db/schema";
import {
	floorHour,
	HOUR_MS,
	hourHasActivity,
	oldestEventAt,
	rollupHourStatements,
} from "../core/db/stats";
import type { Logger } from "../core/log";
import type { Deps } from "../deps";

export const ROLLUP_RECENT_HOURS = 3;
export const BACKFILL_HOURS_PER_RUN = 6;
export const BACKFILL_KEY = "rollup.backfill_before";

export type RollupReport = {
	hours: number[];
	failed_hours: number[];
	rows: Record<number, number>;
	backfill_before: number | "done";
};

async function readCursor(deps: Deps): Promise<number | "done" | null> {
	const row = await deps.db
		.select()
		.from(settings)
		.where(eq(settings.key, BACKFILL_KEY))
		.get();
	if (!row) return null;
	let value: unknown;
	try {
		value = JSON.parse(row.valueJson);
	} catch {
		return null;
	}
	return value === "done" || typeof value === "number" ? value : null;
}

async function writeCursor(deps: Deps, value: number | "done") {
	const valueJson = JSON.stringify(value);
	const updatedAt = deps.now();
	await deps.db
		.insert(settings)
		.values({ key: BACKFILL_KEY, valueJson, updatedAt })
		.onConflictDoUpdate({
			target: settings.key,
			set: { valueJson, updatedAt },
		});
}

export async function rollup(
	deps: Deps,
	logger: Logger,
): Promise<RollupReport> {
	const current = floorHour(deps.now());
	const hours: number[] = [];
	const failed: number[] = [];
	const rows: Record<number, number> = {};

	const recompute = async (hour: number): Promise<boolean> => {
		hours.push(hour);
		try {
			if (!(await hourHasActivity(deps.db, hour))) {
				rows[hour] = 0;
				return true;
			}
			const results = await deps.db.batch([
				...rollupHourStatements(deps.db, hour),
				deps.db
					.select({ n: count() })
					.from(statsHourly)
					.where(eq(statsHourly.hour, hour)),
			]);
			const [written] = results[results.length - 1] as { n: number }[];
			rows[hour] = written?.n ?? /* istanbul ignore next */ 0;
			return true;
		} catch (err) {
			failed.push(hour);
			logger.error("rollup.hour_failed", { hour, error: String(err) });
			return false;
		}
	};

	for (let i = 0; i < ROLLUP_RECENT_HOURS; i++) {
		await recompute(current - i * HOUR_MS);
	}

	const oldestRecent = current - (ROLLUP_RECENT_HOURS - 1) * HOUR_MS;
	let cursor = (await readCursor(deps)) ?? oldestRecent;
	if (cursor !== "done") {
		const oldest = await oldestEventAt(deps.db);
		const floor = oldest === null ? null : floorHour(oldest);
		if (floor === null || floor >= cursor) {
			cursor = "done";
		} else {
			for (let i = 0; i < BACKFILL_HOURS_PER_RUN; i++) {
				const hour: number = cursor - HOUR_MS;
				if (hour < floor || !(await recompute(hour))) break;
				cursor = hour;
			}
			if (cursor <= floor) cursor = "done";
		}
		await writeCursor(deps, cursor);
	}

	return { hours, failed_hours: failed, rows, backfill_before: cursor };
}
