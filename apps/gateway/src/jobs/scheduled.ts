import { startArchiveRun } from "../core/archive-run";
import { isBackupRunning, startBackupRun } from "../core/backup-run";
import { purgeExpiredIngressRequests } from "../core/db/ingress-requests";
import { purgeExpiredSessions } from "../core/db/sessions";
import { beat, type JobName } from "../core/heartbeat";
import { createLogger, type Logger } from "../core/log";
import { readSetting, STORAGE_SETTING } from "../core/settings";
import type { Deps } from "../deps";
import { runAlerts } from "./alerts/job";
import { dayOf } from "./archive/keys";
import { reconcile } from "./reconcile";
import { rollup } from "./rollup";

export const RECONCILE_CRON = "* * * * *";
export const ROLLUP_CRON = "*/5 * * * *";
export const ARCHIVE_CRON = "0 3 * * *";
export const BACKUP_CRON = "0 20 * * *";

const DAY_MS = 86_400_000;

async function beatSafe(
	deps: Deps,
	logger: Logger,
	jobs: JobName | readonly JobName[],
): Promise<void> {
	try {
		await beat(deps.db, jobs, deps.now());
	} catch (err) {
		logger.error("heartbeat.failed", { jobs, error: String(err) });
	}
}

export async function runScheduled(cron: string, deps: Deps): Promise<void> {
	const logger = createLogger(deps.env, { cron });
	if (cron === RECONCILE_CRON) {
		const succeeded: JobName[] = [];
		try {
			logger.info("reconcile.run", await reconcile(deps));
			succeeded.push("reconcile");
		} catch (err) {
			logger.error("reconcile.failed", { error: String(err) });
		}
		try {
			const r = await runAlerts(deps, logger);
			logger.info("alerts.run", r);
			succeeded.push("alerts");
		} catch (err) {
			logger.error("alerts.failed", { error: String(err) });
		}
		await beatSafe(deps, logger, succeeded);
		try {
			const count = await purgeExpiredSessions(deps.db, deps.now());
			logger.info("sessions.purged", { count });
		} catch (err) {
			logger.error("sessions.purge_failed", { error: String(err) });
		}
		try {
			const { value: storage } = await readSetting(deps.db, STORAGE_SETTING);
			const cutoff = deps.now() - storage.ingress_log_retention_days * DAY_MS;
			const count = await purgeExpiredIngressRequests(deps.db, cutoff);
			logger.info("ingress_log.purged", { count });
		} catch (err) {
			logger.error("ingress_log.purge_failed", { error: String(err) });
		}
		return;
	}
	if (cron === ROLLUP_CRON) {
		try {
			logger.info("rollup.run", await rollup(deps, logger));
			await beatSafe(deps, logger, "rollup");
		} catch (err) {
			logger.error("rollup.failed", { error: String(err) });
		}
		return;
	}
	if (cron === ARCHIVE_CRON) {
		try {
			await startArchiveRun(
				deps,
				`archive-${dayOf(deps.now())}`,
				"cron",
				logger,
			);
		} catch (err) {
			logger.error("archive.start_failed", { error: String(err) });
		}
		return;
	}
	if (cron === BACKUP_CRON) {
		try {
			const { value: storage } = await readSetting(deps.db, STORAGE_SETTING);
			if (!storage.backup_enabled) {
				logger.info("backup.disabled", {});
				await beatSafe(deps, logger, "backup");
				return;
			}
			if (await isBackupRunning(deps)) {
				logger.info("backup.skipped_running", {});
				await beatSafe(deps, logger, "backup");
				return;
			}
			await startBackupRun(
				deps,
				{ instanceId: `backup-${dayOf(deps.now())}`, trigger: "cron" },
				logger,
			);
			await beatSafe(deps, logger, "backup");
		} catch (err) {
			logger.error("backup.start_failed", { error: String(err) });
		}
		return;
	}
	logger.warn("scheduled.unknown_cron");
}
