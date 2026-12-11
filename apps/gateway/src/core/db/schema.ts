import { INGRESS_OUTCOMES } from "@hookflare/shared";
import { sql } from "drizzle-orm";
import {
	check,
	customType,
	index,
	integer,
	primaryKey,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const PROJECT_STATUSES = ["active", "disabled"] as const;
export const DESTINATION_STATUSES = ["active", "paused", "disabled"] as const;
export const SOURCE_STATUSES = ["active", "disabled"] as const;
export const AUTH_TYPES = ["none", "hmac", "token"] as const;
export const EVENT_ID_FROM = ["none", "header", "json_path"] as const;
export const DELIVERY_KINDS = ["initial", "replay", "test"] as const;
export const DELIVERY_STATUSES = [
	"pending",
	"queued",
	"in_flight",
	"retrying",
	"paused",
	"delivered",
	"failed_final",
	"dead",
] as const;
export const ERROR_KINDS = [
	"http_3xx",
	"http_4xx",
	"http_5xx",
	"timeout",
	"network",
] as const;

export const ROLES = ["admin", "operator", "viewer"] as const;
export const TEST_ERROR_KINDS = [...ERROR_KINDS, "ssrf_blocked"] as const;
export const ALERT_CHANNEL_TYPES = ["discord", "slack", "telegram"] as const;
export const ALERT_RESOURCE_TYPES = ["destination", "system"] as const;
export const ALERT_STATUSES = ["open", "resolved"] as const;
export const NOTIFICATION_KINDS = ["opened", "reminder", "resolved"] as const;
export const NOTIFICATION_STATUSES = [
	"pending",
	"sending",
	"sent",
	"failed",
] as const;
export const ARCHIVE_KINDS = ["events", "audit"] as const;
export const ARCHIVE_STATUSES = [
	"building",
	"verified",
	"purged",
	"failed",
	"expired",
] as const;
export const BACKUP_STATUSES = [
	"running",
	"verified",
	"failed",
	"expiring",
] as const;
export const BACKUP_TRIGGERS = ["cron", "manual"] as const;

export type AuthType = (typeof AUTH_TYPES)[number];
export type EventIdFrom = (typeof EVENT_ID_FROM)[number];
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
export type ErrorKind = (typeof ERROR_KINDS)[number];
export type Role = (typeof ROLES)[number];
export type TestErrorKind = (typeof TEST_ERROR_KINDS)[number];

function inList(column: string, values: readonly string[]) {
	return sql.raw(`"${column}" IN (${values.map((v) => `'${v}'`).join(", ")})`);
}

const bytes = customType<{
	data: Uint8Array;
	driverData: ArrayBuffer | Uint8Array | number[];
}>({
	dataType: () => "blob",
	toDriver: (value) => value,
	fromDriver: (value) => {
		if (value instanceof Uint8Array) {
			return value;
		}
		return Array.isArray(value)
			? Uint8Array.from(value)
			: new Uint8Array(value);
	},
});

export const settings = sqliteTable("settings", {
	key: text("key").primaryKey(),
	valueJson: text("value_json").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

export const projects = sqliteTable(
	"projects",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		status: text("status", { enum: PROJECT_STATUSES })
			.notNull()
			.default("active"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	() => [check("projects_status_check", inList("status", PROJECT_STATUSES))],
);

export const destinations = sqliteTable(
	"destinations",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => projects.id),
		name: text("name").notNull(),
		url: text("url").notNull(),
		status: text("status", { enum: DESTINATION_STATUSES })
			.notNull()
			.default("active"),
		signingSecretEnc: text("signing_secret_enc").notNull(),
		signingSecretPrevEnc: text("signing_secret_prev_enc"),
		signingSecretPrevExpiresAt: integer("signing_secret_prev_expires_at"),
		timeoutMs: integer("timeout_ms"),
		maxAttempts: integer("max_attempts"),
		backoffBaseS: integer("backoff_base_s"),
		backoffMaxS: integer("backoff_max_s"),
		maxInFlight: integer("max_in_flight"),
		rateLimitPerS: integer("rate_limit_per_s"),
		consecutiveFailures: integer("consecutive_failures").notNull().default(0),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [
		check("destinations_status_check", inList("status", DESTINATION_STATUSES)),
		index("destinations_consecutive_failures_idx").on(t.consecutiveFailures),
	],
);

export const sources = sqliteTable(
	"sources",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => projects.id),
		destinationId: text("destination_id")
			.notNull()
			.references(() => destinations.id),
		name: text("name").notNull(),
		status: text("status", { enum: SOURCE_STATUSES })
			.notNull()
			.default("active"),
		authType: text("auth_type", { enum: AUTH_TYPES }).notNull(),
		authConfig: text("auth_config", { mode: "json" })
			.$type<Record<string, unknown>>()
			.notNull(),
		secretEnc: text("secret_enc"),
		secretPrevEnc: text("secret_prev_enc"),
		secretPrevExpiresAt: integer("secret_prev_expires_at"),
		eventIdFrom: text("event_id_from", { enum: EVENT_ID_FROM })
			.notNull()
			.default("none"),
		eventIdSelector: text("event_id_selector"),
		maxBodyBytes: integer("max_body_bytes"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	() => [
		check("sources_status_check", inList("status", SOURCE_STATUSES)),
		check("sources_auth_type_check", inList("auth_type", AUTH_TYPES)),
		check(
			"sources_event_id_from_check",
			inList("event_id_from", EVENT_ID_FROM),
		),
		check(
			"sources_secret_check",
			sql.raw(`("auth_type" = 'none') = ("secret_enc" IS NULL)`),
		),
		check(
			"sources_event_id_check",
			sql.raw(`("event_id_from" = 'none') = ("event_id_selector" IS NULL)`),
		),
	],
);

export const webhookEvents = sqliteTable(
	"webhook_events",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id").notNull(),
		sourceId: text("source_id")
			.notNull()
			.references(() => sources.id),
		providerEventId: text("provider_event_id"),
		receivedAt: integer("received_at").notNull(),
		headersJson: text("headers_json", { mode: "json" })
			.$type<Record<string, string>>()
			.notNull(),
		contentType: text("content_type"),
		sizeBytes: integer("size_bytes").notNull(),
		payloadSha256: text("payload_sha256").notNull(),
		bodyInline: bytes("body_inline").notNull(),
		r2Key: text("r2_key"),
		archiveBatchId: text("archive_batch_id"),
		archivePart: integer("archive_part"),
	},
	(t) => [
		index("webhook_events_source_received_idx").on(t.sourceId, t.receivedAt),
		index("webhook_events_project_received_idx").on(t.projectId, t.receivedAt),
		index("webhook_events_received_idx").on(t.receivedAt),
		index("webhook_events_archive_mark_idx").on(
			t.archiveBatchId,
			t.archivePart,
		),
		uniqueIndex("webhook_events_source_provider_uq")
			.on(t.sourceId, t.providerEventId)
			.where(sql`provider_event_id IS NOT NULL`),
	],
);

export const deliveries = sqliteTable(
	"deliveries",
	{
		id: text("id").primaryKey(),
		eventId: text("event_id")
			.notNull()
			.references(() => webhookEvents.id),
		destinationId: text("destination_id")
			.notNull()
			.references(() => destinations.id),
		projectId: text("project_id").notNull(),
		kind: text("kind", { enum: DELIVERY_KINDS }).notNull(),
		status: text("status", { enum: DELIVERY_STATUSES }).notNull(),
		attemptCount: integer("attempt_count").notNull().default(0),
		enqueuedAt: integer("enqueued_at"),
		nextAttemptAt: integer("next_attempt_at"),
		leaseUntil: integer("lease_until"),
		lastHttpStatus: integer("last_http_status"),
		lastError: text("last_error"),
		completedAt: integer("completed_at"),
		createdBy: text("created_by"),
		createdAt: integer("created_at").notNull(),
	},
	(t) => [
		check("deliveries_kind_check", inList("kind", DELIVERY_KINDS)),
		check("deliveries_status_check", inList("status", DELIVERY_STATUSES)),
		index("deliveries_event_idx").on(t.eventId),
		index("deliveries_destination_created_idx").on(
			t.destinationId,
			t.createdAt,
		),
		index("deliveries_status_next_attempt_idx").on(t.status, t.nextAttemptAt),
		index("deliveries_status_enqueued_idx").on(t.status, t.enqueuedAt),
		index("deliveries_status_completed_idx").on(t.status, t.completedAt),
	],
);

export const ingressRequests = sqliteTable(
	"ingress_requests",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => projects.id),
		sourceId: text("source_id")
			.notNull()
			.references(() => sources.id),
		receivedAt: integer("received_at").notNull(),
		outcome: text("outcome", { enum: INGRESS_OUTCOMES }).notNull(),
		httpStatus: integer("http_status").notNull(),
		reason: text("reason"),
		eventId: text("event_id"),
		providerEventId: text("provider_event_id"),
		headersJson: text("headers_json", { mode: "json" }).$type<
			Record<string, string>
		>(),
		headersTruncated: integer("headers_truncated", { mode: "boolean" })
			.notNull()
			.default(false),
		contentType: text("content_type"),
		sizeBytes: integer("size_bytes"),
		payloadSha256: text("payload_sha256"),
		count: integer("count").notNull().default(1),
		aggregated: integer("aggregated", { mode: "boolean" })
			.notNull()
			.default(false),
	},
	(t) => [
		check(
			"ingress_requests_outcome_check",
			inList("outcome", INGRESS_OUTCOMES),
		),
		index("ingress_requests_project_received_idx").on(
			t.projectId,
			t.receivedAt,
			t.id,
		),
		index("ingress_requests_source_received_idx").on(t.sourceId, t.receivedAt),
		index("ingress_requests_event_idx").on(t.eventId),
		index("ingress_requests_received_idx").on(t.receivedAt),
	],
);

export const deliveryAttempts = sqliteTable(
	"delivery_attempts",
	{
		id: text("id").primaryKey(),
		deliveryId: text("delivery_id")
			.notNull()
			.references(() => deliveries.id),
		attemptNo: integer("attempt_no").notNull(),
		startedAt: integer("started_at").notNull(),
		durationMs: integer("duration_ms").notNull(),
		httpStatus: integer("http_status"),
		errorKind: text("error_kind", { enum: ERROR_KINDS }),
		errorMessage: text("error_message"),
		responseSnippet: text("response_snippet"),
	},
	(t) => [
		uniqueIndex("delivery_attempts_delivery_attempt_uq").on(
			t.deliveryId,
			t.attemptNo,
		),
		index("delivery_attempts_started_idx").on(t.startedAt),
		check(
			"delivery_attempts_error_kind_check",
			sql.raw(
				`"error_kind" IS NULL OR "error_kind" IN (${ERROR_KINDS.map((v) => `'${v}'`).join(", ")})`,
			),
		),
	],
);

export const users = sqliteTable(
	"users",
	{
		username: text("username").primaryKey(),
		role: text("role", { enum: ROLES }).notNull(),
		passwordHash: text("password_hash"),
		passwordChangedAt: integer("password_changed_at"),
		ssoProviderId: text("sso_provider_id"),
		ssoEmail: text("sso_email"),
		ssoSubject: text("sso_subject"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
		disabledAt: integer("disabled_at"),
	},
	(t) => [
		check("users_role_check", inList("role", ROLES)),
		uniqueIndex("users_sso_identity_uq").on(t.ssoProviderId, t.ssoSubject),
	],
);

export const sessions = sqliteTable(
	"sessions",
	{
		idHash: text("id_hash").primaryKey(),
		username: text("username")
			.notNull()
			.references(() => users.username, { onDelete: "cascade" }),
		createdAt: integer("created_at").notNull(),
		lastSeenAt: integer("last_seen_at").notNull(),
		expiresAt: integer("expires_at").notNull(),
	},
	(t) => [
		index("sessions_username_idx").on(t.username),
		index("sessions_expires_idx").on(t.expiresAt),
	],
);

export const apiTokens = sqliteTable(
	"api_tokens",
	{
		id: text("id").primaryKey(),
		tokenHash: text("token_hash").notNull().unique(),
		username: text("username")
			.notNull()
			.references(() => users.username, { onDelete: "cascade" }),
		name: text("name").notNull(),
		createdAt: integer("created_at").notNull(),
		expiresAt: integer("expires_at"),
		lastUsedAt: integer("last_used_at"),
		revokedAt: integer("revoked_at"),
	},
	(t) => [index("api_tokens_username_idx").on(t.username)],
);

export const auditLogs = sqliteTable(
	"audit_logs",
	{
		id: text("id").primaryKey(),
		actor: text("actor").notNull(),
		action: text("action").notNull(),
		resourceType: text("resource_type").notNull(),
		resourceId: text("resource_id"),
		reason: text("reason"),
		diffJson: text("diff_json", { mode: "json" }).$type<
			Record<string, unknown>
		>(),
		at: integer("at").notNull(),
	},
	(t) => [
		index("audit_logs_at_idx").on(t.at),
		index("audit_logs_resource_idx").on(t.resourceType, t.resourceId, t.at),
		index("audit_logs_actor_idx").on(t.actor, t.at),
	],
);

export const testDeliveries = sqliteTable(
	"test_deliveries",
	{
		id: text("id").primaryKey(),
		destinationId: text("destination_id")
			.notNull()
			.references(() => destinations.id),
		projectId: text("project_id").notNull(),
		actor: text("actor").notNull(),
		startedAt: integer("started_at").notNull(),
		durationMs: integer("duration_ms").notNull(),
		httpStatus: integer("http_status"),
		errorKind: text("error_kind", { enum: TEST_ERROR_KINDS }),
		errorMessage: text("error_message"),
		responseSnippet: text("response_snippet"),
	},
	(t) => [
		index("test_deliveries_destination_started_idx").on(
			t.destinationId,
			t.startedAt,
		),
		check(
			"test_deliveries_error_kind_check",
			sql.raw(
				`"error_kind" IS NULL OR "error_kind" IN (${TEST_ERROR_KINDS.map((v) => `'${v}'`).join(", ")})`,
			),
		),
	],
);

export type ProjectRow = typeof projects.$inferSelect;
export type DestinationRow = typeof destinations.$inferSelect;
export type SourceRow = typeof sources.$inferSelect;
export type WebhookEventRow = typeof webhookEvents.$inferSelect;
export type DeliveryRow = typeof deliveries.$inferSelect;
export type DeliveryAttemptRow = typeof deliveryAttempts.$inferSelect;
export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type ApiTokenRow = typeof apiTokens.$inferSelect;
export type AuditLogRow = typeof auditLogs.$inferSelect;
export type TestDeliveryRow = typeof testDeliveries.$inferSelect;

export const statsHourly = sqliteTable(
	"stats_hourly",
	{
		hour: integer("hour").notNull(),
		projectId: text("project_id").notNull(),
		sourceId: text("source_id").notNull(),
		destinationId: text("destination_id").notNull(),
		received: integer("received").notNull().default(0),
		delivered: integer("delivered").notNull().default(0),
		failedFinal: integer("failed_final").notNull().default(0),
		dead: integer("dead").notNull().default(0),
		attempts: integer("attempts").notNull().default(0),
	},
	(t) => [
		primaryKey({
			columns: [t.hour, t.projectId, t.sourceId, t.destinationId],
		}),
		index("stats_hourly_project_hour_idx").on(t.projectId, t.hour),
	],
);

export type StatsHourlyRow = typeof statsHourly.$inferSelect;

export const alertChannels = sqliteTable(
	"alert_channels",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		type: text("type", { enum: ALERT_CHANNEL_TYPES }).notNull(),
		configEnc: text("config_enc").notNull(),
		configFingerprint: text("config_fingerprint").notNull(),
		chatId: text("chat_id"),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		rulesJson: text("rules_json").notNull().default("[]"),
		projectIdsJson: text("project_ids_json").notNull().default("[]"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	() => [
		check("alert_channels_type_check", inList("type", ALERT_CHANNEL_TYPES)),
	],
);

export const ssoProviders = sqliteTable(
	"sso_providers",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		issuer: text("issuer").notNull(),
		clientId: text("client_id").notNull(),
		clientSecretEnc: text("client_secret_enc").notNull(),
		clientSecretFingerprint: text("client_secret_fingerprint").notNull(),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("sso_providers_name_uq").on(t.name),
		uniqueIndex("sso_providers_issuer_uq").on(t.issuer),
	],
);

export const ssoAllowedEmails = sqliteTable(
	"sso_allowed_emails",
	{
		providerId: text("provider_id")
			.notNull()
			.references(() => ssoProviders.id),
		email: text("email").notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.providerId, t.email] }),
		index("sso_allowed_emails_email_idx").on(t.email),
	],
);

export const alerts = sqliteTable(
	"alerts",
	{
		id: text("id").primaryKey(),
		rule: text("rule").notNull(),
		resourceType: text("resource_type", {
			enum: ALERT_RESOURCE_TYPES,
		}).notNull(),
		resourceId: text("resource_id").notNull(),
		projectId: text("project_id"),
		status: text("status", { enum: ALERT_STATUSES }).notNull(),
		openedAt: integer("opened_at").notNull(),
		lastNotifiedAt: integer("last_notified_at"),
		resolvedAt: integer("resolved_at"),
		detailsJson: text("details_json").notNull().default("{}"),
	},
	(t) => [
		check(
			"alerts_resource_type_check",
			inList("resource_type", ALERT_RESOURCE_TYPES),
		),
		check("alerts_status_check", inList("status", ALERT_STATUSES)),
		uniqueIndex("alerts_open_key_uq")
			.on(t.rule, t.resourceType, t.resourceId)
			.where(sql`status = 'open'`),
		index("alerts_status_opened_idx").on(t.status, t.openedAt),
	],
);

export const alertNotifications = sqliteTable(
	"alert_notifications",
	{
		id: text("id").primaryKey(),
		alertId: text("alert_id")
			.notNull()
			.references(() => alerts.id),
		channelId: text("channel_id")
			.notNull()
			.references(() => alertChannels.id),
		kind: text("kind", { enum: NOTIFICATION_KINDS }).notNull(),
		status: text("status", { enum: NOTIFICATION_STATUSES })
			.notNull()
			.default("pending"),
		tries: integer("tries").notNull().default(0),
		lastError: text("last_error"),
		createdAt: integer("created_at").notNull(),
		claimedAt: integer("claimed_at"),
		sentAt: integer("sent_at"),
	},
	(t) => [
		check("alert_notifications_kind_check", inList("kind", NOTIFICATION_KINDS)),
		check(
			"alert_notifications_status_check",
			inList("status", NOTIFICATION_STATUSES),
		),
		index("alert_notifications_status_created_idx").on(t.status, t.createdAt),
		index("alert_notifications_alert_idx").on(t.alertId),
	],
);

export type AlertChannelRow = typeof alertChannels.$inferSelect;
export type AlertRow = typeof alerts.$inferSelect;
export type AlertNotificationRow = typeof alertNotifications.$inferSelect;
export type SsoProviderRow = typeof ssoProviders.$inferSelect;
export type SsoAllowedEmailRow = typeof ssoAllowedEmails.$inferSelect;

export const archiveBatches = sqliteTable(
	"archive_batches",
	{
		id: text("id").primaryKey(),
		kind: text("kind", { enum: ARCHIVE_KINDS }).notNull(),
		day: text("day").notNull(),
		status: text("status", { enum: ARCHIVE_STATUSES }).notNull(),
		withFiles: integer("with_files", { mode: "boolean" }).notNull(),
		partCount: integer("part_count").notNull().default(0),
		itemCount: integer("item_count").notNull().default(0),
		bytes: integer("bytes").notNull().default(0),
		workflowInstanceId: text("workflow_instance_id").notNull(),
		error: text("error"),
		createdAt: integer("created_at").notNull(),
		verifiedAt: integer("verified_at"),
		purgedAt: integer("purged_at"),
	},
	(t) => [
		check("archive_batches_kind_check", inList("kind", ARCHIVE_KINDS)),
		check("archive_batches_status_check", inList("status", ARCHIVE_STATUSES)),
		index("archive_batches_status_idx").on(t.status),
		index("archive_batches_day_idx").on(t.day),
	],
);

export const archiveParts = sqliteTable(
	"archive_parts",
	{
		batchId: text("batch_id")
			.notNull()
			.references(() => archiveBatches.id),
		partNo: integer("part_no").notNull(),
		r2Key: text("r2_key"),
		itemCount: integer("item_count").notNull(),
		bytes: integer("bytes").notNull(),
		sha256: text("sha256"),
		firstId: text("first_id").notNull(),
		lastId: text("last_id").notNull(),
	},
	(t) => [primaryKey({ columns: [t.batchId, t.partNo] })],
);

export type ArchiveBatchRow = typeof archiveBatches.$inferSelect;
export type ArchivePartRow = typeof archiveParts.$inferSelect;

export const backups = sqliteTable(
	"backups",
	{
		id: text("id").primaryKey(),
		day: text("day").notNull(),
		status: text("status", { enum: BACKUP_STATUSES }).notNull(),
		prefix: text("prefix").notNull(),
		partCount: integer("part_count").notNull().default(0),
		rowCountsJson: text("row_counts_json").notNull().default("{}"),
		bytes: integer("bytes").notNull().default(0),
		instanceId: text("instance_id").notNull(),
		trigger: text("trigger", { enum: BACKUP_TRIGGERS }).notNull(),
		startedAt: integer("started_at").notNull(),
		finishedAt: integer("finished_at"),
		error: text("error"),
	},
	(t) => [
		check("backups_status_check", inList("status", BACKUP_STATUSES)),
		index("backups_status_finished_idx").on(t.status, t.finishedAt),
		index("backups_started_at_idx").on(t.startedAt),
		uniqueIndex("backups_one_running_idx")
			.on(t.status)
			.where(sql`status = 'running'`),
	],
);

export type BackupRow = typeof backups.$inferSelect;
