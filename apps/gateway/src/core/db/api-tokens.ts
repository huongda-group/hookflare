import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import type { Db } from "../../deps";
import { newId } from "../ids";
import { canSignInSql } from "./credential";
import {
	type ApiTokenRow,
	apiTokens,
	auditLogs,
	type Role,
	users,
} from "./schema";

export type TokenActor = {
	username: string;
	role: Role;
	tokenId: string;
	lastUsedAt: number | null;
};

export function insertApiTokenStmt(db: Db, row: ApiTokenRow) {
	return db.insert(apiTokens).values(row);
}

export function insertApiTokenIfUserCanSignInStmt(db: Db, row: ApiTokenRow) {
	return db.insert(apiTokens).select(
		db
			.select({
				id: sql<string>`${row.id}`.as("id"),
				tokenHash: sql<string>`${row.tokenHash}`.as("token_hash"),
				username: users.username,
				name: sql<string>`${row.name}`.as("name"),
				createdAt: sql<number>`${row.createdAt}`.as("created_at"),
				expiresAt: sql<number | null>`${row.expiresAt}`.as("expires_at"),
				lastUsedAt: sql<number | null>`${row.lastUsedAt}`.as("last_used_at"),
				revokedAt: sql<number | null>`${row.revokedAt}`.as("revoked_at"),
			})
			.from(users)
			.where(and(eq(users.username, row.username), canSignInSql)),
	);
}

export async function findTokenActor(
	db: Db,
	tokenHash: string,
	now: number,
): Promise<TokenActor | undefined> {
	return db
		.select({
			username: apiTokens.username,
			role: users.role,
			tokenId: apiTokens.id,
			lastUsedAt: apiTokens.lastUsedAt,
		})
		.from(apiTokens)
		.innerJoin(users, eq(users.username, apiTokens.username))
		.where(
			and(
				eq(apiTokens.tokenHash, tokenHash),
				isNull(apiTokens.revokedAt),
				or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, now)),
				isNull(users.disabledAt),
				canSignInSql,
			),
		)
		.get();
}

export function touchApiTokenStmt(db: Db, id: string, now: number) {
	return db
		.update(apiTokens)
		.set({ lastUsedAt: now })
		.where(eq(apiTokens.id, id));
}

export async function listApiTokens(
	db: Db,
	username: string,
): Promise<ApiTokenRow[]> {
	return db
		.select()
		.from(apiTokens)
		.where(eq(apiTokens.username, username))
		.orderBy(desc(apiTokens.createdAt), desc(apiTokens.id))
		.all();
}

export function revokeApiTokenStmt(
	db: Db,
	username: string,
	id: string,
	now: number,
) {
	return db
		.update(apiTokens)
		.set({ revokedAt: now })
		.where(
			and(
				eq(apiTokens.id, id),
				eq(apiTokens.username, username),
				isNull(apiTokens.revokedAt),
			),
		)
		.returning();
}

export function revokeUserApiTokensStmt(db: Db, username: string, now: number) {
	return db
		.update(apiTokens)
		.set({ revokedAt: now })
		.where(and(eq(apiTokens.username, username), isNull(apiTokens.revokedAt)));
}

export function revokeDisabledUserApiTokensStmts(
	db: Db,
	a: { username: string; now: number; actor: string; reason: string | null },
) {
	return [
		db
			.update(apiTokens)
			.set({ revokedAt: a.now })
			.where(
				and(
					eq(apiTokens.username, a.username),
					isNull(apiTokens.revokedAt),
					sql`EXISTS (SELECT 1 FROM users WHERE username = ${a.username} AND disabled_at = ${a.now})`,
				),
			),
		db.insert(auditLogs).select(
			db
				.select({
					id: sql<string>`${newId("aud", a.now)}`.as("id"),
					actor: sql<string>`${a.actor}`.as("actor"),
					action: sql<string>`'api_token.revoked'`.as("action"),
					resourceType: sql<string>`'user'`.as("resource_type"),
					resourceId: sql<string>`${a.username}`.as("resource_id"),
					reason: sql<string | null>`${a.reason}`.as("reason"),
					diffJson:
						sql<string>`json_object('revoked_ids', (SELECT json_group_array(id) FROM (SELECT id FROM api_tokens WHERE username = ${a.username} AND revoked_at = ${a.now} ORDER BY id)), 'cause', 'user.disabled')`.as(
							"diff_json",
						),
					at: sql<number>`${a.now}`.as("at"),
				})
				.from(sql`(SELECT 1)`)
				.where(sql`changes() > 0`),
		),
	] as const;
}
