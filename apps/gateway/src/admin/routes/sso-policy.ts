import { putSsoPolicyRequest, type SsoPolicy } from "@hookflare/shared";
import { sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import type { AppBindings } from "../../app";
import {
	canSignInSql,
	lastAdminGuardStmt,
	revokeUsersAccessStmts,
	ssoSignInSql,
} from "../../core/db/credential";
import { isLastAdminGuardViolation } from "../../core/db/errors";
import { settings } from "../../core/db/schema";
import {
	PASSWORD_LOGIN_SETTING,
	readSetting,
	upsertSetting,
} from "../../core/settings";
import type { Db } from "../../deps";
import { requirePermission } from "../auth/permission";
import { auditStmt, readJson } from "../http";

async function countUsers(db: Db, where: ReturnType<typeof sql>) {
	const row = await db.get<{ n: number }>(
		sql`SELECT COUNT(*) AS n FROM users WHERE ${where}`,
	);
	return row!.n;
}

async function readPolicy(db: Db, requester: string): Promise<SsoPolicy> {
	const setting = await readSetting(db, PASSWORD_LOGIN_SETTING);
	return {
		password_login: setting.value.enabled,
		updated_at: setting.updatedAt,
		sso_admin_ready:
			(await countUsers(
				db,
				sql`role = 'admin' AND disabled_at IS NULL AND ${ssoSignInSql}`,
			)) > 0,
		password_only_users: await countUsers(
			db,
			sql`disabled_at IS NULL AND password_hash IS NOT NULL AND NOT ${ssoSignInSql}`,
		),
		requester_keeps_access:
			(await countUsers(
				db,
				sql`username = ${requester} AND disabled_at IS NULL AND ${ssoSignInSql}`,
			)) > 0,
	};
}

export function ssoPolicyRoutes() {
	const routes = new Hono<AppBindings>();
	const guard = requirePermission("users.manage");

	const requesterOf = (c: Context<AppBindings>) =>
		c.var.actor?.username ?? /* istanbul ignore next */ "";

	routes.get("/", guard, async (c) =>
		c.json(await readPolicy(c.var.deps.db, requesterOf(c))),
	);

	routes.put("/", guard, async (c) => {
		const body = await readJson(c, putSsoPolicyRequest);
		if (!body.ok) return body.response;
		const { db, now } = c.var.deps;
		const { password_login: enabled, version, reason } = body.value;
		const before = await readSetting(db, PASSWORD_LOGIN_SETTING);
		if (before.value.enabled === enabled)
			return c.json(await readPolicy(db, requesterOf(c)));
		const ts = Math.max(now(), (version ?? 0) + 1);
		const conflictGuard = db.insert(settings).select(
			db
				.select({
					key: sql<string>`'__settings_conflict__'`.as("key"),
					valueJson: sql<string>`NULL`.as("value_json"),
					updatedAt: sql<number>`0`.as("updated_at"),
				})
				.from(sql`(SELECT 1)`)
				.where(
					sql`NOT ((SELECT updated_at FROM settings WHERE key = ${PASSWORD_LOGIN_SETTING.key}) IS ${version})`,
				),
		);
		const revocations = enabled
			? []
			: revokeUsersAccessStmts(db, {
					usersWhere: sql`NOT ${canSignInSql}`,
					now: ts,
				});
		try {
			await db.batch([
				conflictGuard,
				upsertSetting(db, PASSWORD_LOGIN_SETTING.key, { enabled }, ts),
				...revocations,
				lastAdminGuardStmt(db),
				auditStmt(c, {
					action: "settings.updated",
					resourceType: "settings",
					resourceId: PASSWORD_LOGIN_SETTING.key,
					reason,
					diff: {
						before: { enabled: before.value.enabled },
						after: { enabled },
					},
				}),
			] as unknown as Parameters<typeof db.batch>[0]);
		} catch (err) {
			const current = await readSetting(db, PASSWORD_LOGIN_SETTING);
			if (current.updatedAt !== version)
				return c.json({ error: "conflict" }, 409);
			if (isLastAdminGuardViolation(err))
				return c.json({ error: "last_admin" }, 409);
			throw err;
		}
		return c.json(await readPolicy(db, requesterOf(c)));
	});

	return routes;
}
