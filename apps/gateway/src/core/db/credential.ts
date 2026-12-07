import { sql } from "drizzle-orm";
import type { UserRow } from "./schema";

export const canSignInSql = sql`(password_hash IS NOT NULL OR sso_email IS NOT NULL)`;

export const provenAdminSql = sql`(role = 'admin' AND disabled_at IS NULL AND (password_hash IS NOT NULL OR sso_subject IS NOT NULL))`;

export function canSignIn(
	row: Pick<UserRow, "passwordHash" | "ssoEmail">,
): boolean {
	return row.passwordHash !== null || row.ssoEmail !== null;
}
