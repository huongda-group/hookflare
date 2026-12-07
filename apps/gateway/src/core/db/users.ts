import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { Db } from "../../deps";
import { provenAdminSql } from "./credential";
import { type Role, type UserRow, users } from "./schema";

export async function getUser(
	db: Db,
	username: string,
): Promise<UserRow | undefined> {
	return db.select().from(users).where(eq(users.username, username)).get();
}

export async function listUsers(
	db: Db,
	opts: { after?: string; limit: number },
): Promise<UserRow[]> {
	return db
		.select()
		.from(users)
		.where(opts.after ? gt(users.username, opts.after) : undefined)
		.orderBy(asc(users.username))
		.limit(opts.limit + 1)
		.all();
}

export function updateUserStmt(
	db: Db,
	username: string,
	set: {
		role?: Role;
		disabledAt?: number | null;
		updatedAt: number;
		ssoEmail?: string | null;
		ssoIssuer?: null;
		ssoSubject?: null;
	},
	existing: Pick<
		UserRow,
		"role" | "disabledAt" | "passwordHash" | "ssoSubject"
	>,
) {
	const staysEnabledAdmin =
		(set.role === undefined || set.role === "admin") && set.disabledAt == null;
	const losesSsoProof =
		set.ssoEmail !== undefined &&
		existing.role === "admin" &&
		existing.disabledAt === null &&
		existing.passwordHash === null &&
		existing.ssoSubject !== null;
	return db
		.update(users)
		.set(set)
		.where(
			and(
				eq(users.username, username),
				staysEnabledAdmin && !losesSsoProof
					? undefined
					: sql`(SELECT count(*) FROM users WHERE ${provenAdminSql} AND username <> ${username}) > 0`,
			),
		)
		.returning();
}
