import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../../deps";
import { apiTokens, sessions, settings, type UserRow } from "./schema";

export const canSignInSql = sql`(
  password_hash IS NOT NULL OR (
    sso_subject IS NOT NULL AND EXISTS (
      SELECT 1 FROM sso_providers p
      JOIN sso_allowed_emails a ON a.provider_id = p.id
      WHERE p.id = users.sso_provider_id AND p.enabled = 1 AND a.email = users.sso_email
    )
  )
)`;

export const provenAdminSql = sql`(role = 'admin' AND disabled_at IS NULL AND ${canSignInSql})`;

export const setupDoneSql = sql`(password_hash IS NOT NULL OR sso_subject IS NOT NULL)`;

export function canSignIn(
	row: Pick<UserRow, "passwordHash" | "ssoEmail">,
): boolean {
	return row.passwordHash !== null || row.ssoEmail !== null;
}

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
		db.delete(sessions).where(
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
