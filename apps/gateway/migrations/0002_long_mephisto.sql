CREATE TABLE `ingress_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`source_id` text NOT NULL,
	`received_at` integer NOT NULL,
	`outcome` text NOT NULL,
	`http_status` integer NOT NULL,
	`reason` text,
	`event_id` text,
	`provider_event_id` text,
	`headers_json` text,
	`headers_truncated` integer DEFAULT false NOT NULL,
	`content_type` text,
	`size_bytes` integer,
	`payload_sha256` text,
	`count` integer DEFAULT 1 NOT NULL,
	`aggregated` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_id`) REFERENCES `sources`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ingress_requests_outcome_check" CHECK("outcome" IN ('accepted', 'duplicate', 'unauthorized', 'payload_too_large', 'invalid_request', 'rate_limited', 'unavailable'))
);
--> statement-breakpoint
CREATE INDEX `ingress_requests_project_received_idx` ON `ingress_requests` (`project_id`,`received_at`,`id`);--> statement-breakpoint
CREATE INDEX `ingress_requests_source_received_idx` ON `ingress_requests` (`source_id`,`received_at`);--> statement-breakpoint
CREATE INDEX `ingress_requests_event_idx` ON `ingress_requests` (`event_id`);--> statement-breakpoint
CREATE INDEX `ingress_requests_received_idx` ON `ingress_requests` (`received_at`);