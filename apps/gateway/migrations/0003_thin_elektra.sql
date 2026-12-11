DROP INDEX `backups_status_idx`;--> statement-breakpoint
CREATE INDEX `backups_status_finished_idx` ON `backups` (`status`,`finished_at`);