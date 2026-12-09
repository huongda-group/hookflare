import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../../deps";
import { auditInsertIfChanged } from "../audit";
import { canSignInSql } from "./credential";
import { sessions, type UserRow, users } from "./schema";
import { SESSION_ABSOLUTE_MS, SESSION_IDLE_MS } from "./sessions";

export type SsoResolution =
	| { kind: "bound"; user: UserRow }
	| { kind: "linkable"; user: UserRow }
	| { kind: "conflict" }
	| { kind: "none" };

export async function resolveSsoUser(
	db: Db,
	a: { providerId: string; subject: string; email: string },
): Promise<SsoResolution> {
	const bound = await db
		.select()
		.from(users)
		.where(
			and(
				eq(users.ssoProviderId, a.providerId),
				eq(users.ssoSubject, a.subject),
			),
		)
		.get();
	if (bound) return { kind: "bound", user: bound };
	const byUsername = await db
		.select()
		.from(users)
		.where(eq(users.username, a.email))
		.get();
	if (!byUsername) return { kind: "none" };
	if (byUsername.ssoSubject === null)
		return { kind: "linkable", user: byUsername };
	return { kind: "conflict" };
}

export function bindSsoStmt(
	db: Db,
	a: {
		username: string;
		providerId: string;
		subject: string;
		email: string;
		now: number;
	},
) {
	return db
		.update(users)
		.set({
			ssoProviderId: a.providerId,
			ssoSubject: a.subject,
			ssoEmail: a.email,
			updatedAt: a.now,
		})
		.where(and(eq(users.username, a.username), isNull(users.ssoSubject)))
		.returning();
}

export function refreshSsoEmailStmt(
	db: Db,
	a: { username: string; email: string; now: number },
) {
	return db
		.update(users)
		.set({ ssoEmail: a.email, updatedAt: a.now })
		.where(eq(users.username, a.username));
}

export function linkSsoStatements(
	db: Db,
	a: {
		username: string;
		providerId: string;
		subject: string;
		email: string;
		now: number;
	},
) {
	return [
		bindSsoStmt(db, a),
		auditInsertIfChanged(db, {
			actor: a.username,
			action: "user.sso_linked",
			resourceType: "user",
			resourceId: a.username,
			diff: { provider_id: a.providerId, email: a.email },
			at: a.now,
		}),
	] as const;
}

export function changeSsoEmailStatements(
	db: Db,
	a: {
		username: string;
		providerId: string;
		from: string | null;
		to: string;
		now: number;
	},
) {
	return [
		refreshSsoEmailStmt(db, { username: a.username, email: a.to, now: a.now }),
		auditInsertIfChanged(db, {
			actor: a.username,
			action: "user.sso_email_changed",
			resourceType: "user",
			resourceId: a.username,
			diff: { provider_id: a.providerId, from: a.from, to: a.to },
			at: a.now,
		}),
	] as const;
}

export function insertSsoSessionStmt(
	db: Db,
	a: {
		idHash: string;
		username: string;
		providerId: string;
		subject: string;
		now: number;
	},
) {
	const expiresAt = Math.min(
		a.now + SESSION_ABSOLUTE_MS,
		a.now + SESSION_IDLE_MS,
	);
	return db.insert(sessions).select(
		db
			.select({
				idHash: sql<string>`${a.idHash}`.as("id_hash"),
				username: sql<string>`${a.username}`.as("username"),
				createdAt: sql<number>`${a.now}`.as("created_at"),
				lastSeenAt: sql<number>`${a.now}`.as("last_seen_at"),
				expiresAt: sql<number>`${expiresAt}`.as("expires_at"),
			})
			.from(sql`(SELECT 1)`)
			.where(
				sql`EXISTS (SELECT 1 FROM users WHERE username = ${a.username} AND disabled_at IS NULL AND sso_provider_id = ${a.providerId} AND sso_subject = ${a.subject} AND ${canSignInSql})`,
			),
	);
}

export function provisionViewerStatements(
	db: Db,
	a: {
		email: string;
		providerId: string;
		subject: string;
		now: number;
		idHash: string;
	},
) {
	const expiresAt = Math.min(
		a.now + SESSION_ABSOLUTE_MS,
		a.now + SESSION_IDLE_MS,
	);
	return [
		db
			.insert(users)
			.values({
				username: a.email,
				role: "viewer",
				passwordHash: null,
				passwordChangedAt: null,
				ssoProviderId: a.providerId,
				ssoEmail: a.email,
				ssoSubject: a.subject,
				createdAt: a.now,
				updatedAt: a.now,
				disabledAt: null,
			})
			.onConflictDoNothing(),
		auditInsertIfChanged(db, {
			actor: a.email,
			action: "user.onboarded",
			resourceType: "user",
			resourceId: a.email,
			diff: { role: "viewer", via: "sso", provider_id: a.providerId },
			at: a.now,
		}),
		db.insert(sessions).select(
			db
				.select({
					idHash: sql<string>`${a.idHash}`.as("id_hash"),
					username: sql<string>`${a.email}`.as("username"),
					createdAt: sql<number>`${a.now}`.as("created_at"),
					lastSeenAt: sql<number>`${a.now}`.as("last_seen_at"),
					expiresAt: sql<number>`${expiresAt}`.as("expires_at"),
				})
				.from(sql`(SELECT 1)`)
				.where(sql`changes() > 0`),
		),
	] as const;
}
