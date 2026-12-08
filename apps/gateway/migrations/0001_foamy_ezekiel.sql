CREATE TABLE `sso_allowed_emails` (
	`provider_id` text NOT NULL,
	`email` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`provider_id`, `email`),
	FOREIGN KEY (`provider_id`) REFERENCES `sso_providers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `sso_allowed_emails_email_idx` ON `sso_allowed_emails` (`email`);--> statement-breakpoint
CREATE TABLE `sso_providers` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`issuer` text NOT NULL,
	`client_id` text NOT NULL,
	`client_secret_enc` text NOT NULL,
	`client_secret_fingerprint` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sso_providers_name_uq` ON `sso_providers` (`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `sso_providers_issuer_uq` ON `sso_providers` (`issuer`);--> statement-breakpoint
ALTER TABLE `users` ADD `sso_provider_id` text;--> statement-breakpoint
ALTER TABLE `users` ADD `sso_email` text;--> statement-breakpoint
ALTER TABLE `users` ADD `sso_subject` text;--> statement-breakpoint
CREATE UNIQUE INDEX `users_sso_identity_uq` ON `users` (`sso_provider_id`,`sso_subject`);