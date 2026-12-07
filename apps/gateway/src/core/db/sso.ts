import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../../deps";
import { auditInsertIfChanged } from "../audit";
import { sessions, type UserRow, users } from "./schema";
import { SESSION_ABSOLUTE_MS, SESSION_IDLE_MS } from "./sessions";

export type SsoResolution =
	| { kind: "bound" | "bindable"; user: UserRow }
	| { kind: "conflict" }
	| { kind: "none" };

export async function resolveSsoUser(
	db: Db,
	a: { issuer: string; subject: string; email: string },
): Promise<SsoResolution> {
	const bound = await db
		.select()
		.from(users)
		.where(and(eq(users.ssoIssuer, a.issuer), eq(users.ssoSubject, a.subject)))
		.get();
	if (bound) return { kind: "bound", user: bound };
	const byEmail = await db
		.select()
		.from(users)
		.where(eq(users.ssoEmail, a.email))
		.get();
	if (!byEmail) return { kind: "none" };
	if (byEmail.ssoSubject === null) return { kind: "bindable", user: byEmail };
	return { kind: "conflict" };
}

export function bindSsoSubjectStmt(
	db: Db,
	a: {
		username: string;
		email: string;
		issuer: string;
		subject: string;
		now: number;
	},
) {
	return db
		.update(users)
		.set({ ssoIssuer: a.issuer, ssoSubject: a.subject, updatedAt: a.now })
		.where(
			and(
				eq(users.username, a.username),
				eq(users.ssoEmail, a.email),
				isNull(users.ssoSubject),
			),
		)
		.returning();
}

export function insertSsoSessionStmt(
	db: Db,
	a: {
		idHash: string;
		username: string;
		issuer: string;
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
				sql`EXISTS (SELECT 1 FROM users WHERE username = ${a.username} AND disabled_at IS NULL AND sso_issuer = ${a.issuer} AND sso_subject = ${a.subject})`,
			),
	);
}

export function jitAdminStatements(
	db: Db,
	a: {
		email: string;
		issuer: string;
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
				role: "admin",
				passwordHash: null,
				passwordChangedAt: null,
				ssoEmail: a.email,
				ssoIssuer: a.issuer,
				ssoSubject: a.subject,
				createdAt: a.now,
				updatedAt: a.now,
				disabledAt: null,
			})
			.onConflictDoNothing({ target: users.username }),
		auditInsertIfChanged(db, {
			actor: a.email,
			action: "user.onboarded",
			resourceType: "user",
			resourceId: a.email,
			diff: { role: "admin", via: "sso" },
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
