ALTER TABLE `users` ADD `sso_email` text;--> statement-breakpoint
ALTER TABLE `users` ADD `sso_issuer` text;--> statement-breakpoint
ALTER TABLE `users` ADD `sso_subject` text;--> statement-breakpoint
CREATE UNIQUE INDEX `users_sso_email_uq` ON `users` (`sso_email`);--> statement-breakpoint
CREATE UNIQUE INDEX `users_sso_identity_uq` ON `users` (`sso_issuer`,`sso_subject`);