import { type SQL, sql } from "drizzle-orm";
import type { Db } from "../../deps";
import { apiTokens, sessions, settings, users } from "./schema";

export const passwordLoginEnabledSql = sql`NOT EXISTS (
  SELECT 1 FROM settings
  WHERE key = 'password_login' AND json_valid(value_json) AND json_extract(value_json, '$.enabled') = 0
)`;

export const ssoSignInSql = sql`(
  sso_subject IS NOT NULL AND EXISTS (
    SELECT 1 FROM sso_providers p
    JOIN sso_allowed_emails a ON a.provider_id = p.id
    WHERE p.id = users.sso_provider_id AND p.enabled = 1 AND a.email = users.sso_email
  )
)`;

export const canSignInSql = sql`((password_hash IS NOT NULL AND ${passwordLoginEnabledSql}) OR ${ssoSignInSql})`;

export async function canUserSignIn(
	db: Db,
	username: string,
): Promise<boolean> {
	const [row] = await db
		.select({ username: users.username })
		.from(users)
		.where(sql`${users.username} = ${username} AND ${canSignInSql}`)
		.limit(1);
	return row !== undefined;
}

export const provenAdminSql = sql`(role = 'admin' AND disabled_at IS NULL AND ${canSignInSql})`;

export const setupDoneSql = sql`(password_hash IS NOT NULL OR sso_subject IS NOT NULL)`;

export function lastAdminGuardStmt(db: Db) {
	return db.insert(settings).select(
		db
			.select({
				key: sql<string>`'__last_admin_guard__'`.as("key"),
				valueJson: sql<string>`NULL`.as("value_json"),
				updatedAt: sql<number>`0`.as("updated_at"),
			})
			.from(sql`(SELECT 1)`)
			.where(sql`NOT EXISTS (SELECT 1 FROM users WHERE ${provenAdminSql})`),
	);
}

export function revokeUsersAccessStmts(
	db: Db,
	a: { usersWhere: SQL; now: number },
) {
	return [
		db
			.delete(sessions)
			.where(
				sql`${sessions.username} IN (SELECT username FROM users WHERE ${a.usersWhere})`,
			),
		db
			.update(apiTokens)
			.set({ revokedAt: a.now })
			.where(
				sql`${apiTokens.username} IN (SELECT username FROM users WHERE ${a.usersWhere}) AND ${apiTokens.revokedAt} IS NULL`,
			),
	] as const;
}
