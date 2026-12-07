import {
	createUserRequest,
	type Page,
	pageQuery,
	patchUserRequest,
	resetPasswordRequest,
	type User,
} from "@hookflare/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { AppBindings } from "../../app";
import { type AuditAction, auditInsertIfChanged } from "../../core/audit";
import {
	revokeDisabledUserApiTokensStmts,
	revokeUserApiTokensStmt,
} from "../../core/db/api-tokens";
import { isUniqueViolation } from "../../core/db/errors";
import type { UserRow } from "../../core/db/schema";
import { apiTokens, sessions, users } from "../../core/db/schema";
import { deleteUserSessionsStmt } from "../../core/db/sessions";
import { getUser, listUsers, updateUserStmt } from "../../core/db/users";
import { hashPassword } from "../auth/password";
import { requirePermission } from "../auth/permission";
import { auditStmt, readJson, readQuery } from "../http";
import { apiTokenRoutes } from "./api-tokens";

function toUser(r: UserRow): User {
	return {
		username: r.username,
		role: r.role,
		created_at: r.createdAt,
		updated_at: r.updatedAt,
		disabled_at: r.disabledAt,
		has_password: r.passwordHash !== null,
		sso_email: r.ssoEmail,
		sso_linked: r.ssoSubject !== null,
	};
}

export function userRoutes() {
	const routes = new Hono<AppBindings>();
	const guard = requirePermission("users.manage");

	routes.get("/", guard, async (c) => {
		const q = readQuery(c, pageQuery);
		if (!q.ok) return q.response;
		const rows = await listUsers(c.var.deps.db, {
			after: q.value.cursor,
			limit: q.value.limit,
		});
		const page = rows.slice(0, q.value.limit);
		return c.json({
			data: page.map(toUser),
			next_cursor:
				rows.length > q.value.limit
					? (page.at(-1)?.username ?? /* istanbul ignore next */ null)
					: null,
		} satisfies Page<User>);
	});

	routes.post("/", guard, async (c) => {
		const body = await readJson(c, createUserRequest);
		if (!body.ok) return body.response;
		const { db, now } = c.var.deps;
		const ts = now();
		const { reason, ...v } = body.value;
		if (v.password !== undefined && v.password === v.username) {
			return c.json({ error: "password_equals_username" }, 400);
		}
		const passwordHash =
			v.password === undefined ? null : await hashPassword(v.password);
		const row: UserRow = {
			username: v.username,
			role: v.role,
			passwordHash,
			passwordChangedAt: v.password === undefined ? null : ts,
			ssoEmail: v.sso_email ?? null,
			ssoIssuer: null,
			ssoSubject: null,
			createdAt: ts,
			updatedAt: ts,
			disabledAt: null,
		};
		try {
			await db.batch([
				db.insert(users).values(row),
				auditStmt(c, {
					action: "user.created",
					resourceType: "user",
					resourceId: v.username,
					reason,
					diff: { role: v.role },
				}),
			]);
		} catch (err) {
			if (!isUniqueViolation(err)) throw err;
			const cause = err as { message?: unknown; cause?: unknown };
			const haystack = `${String(cause.message)} ${String(cause.cause)}`;
			if (haystack.includes("users.sso_email")) {
				return c.json({ error: "sso_email_taken" }, 409);
			}
			return c.json({ error: "user_exists" }, 409);
		}
		return c.json(toUser(row), 201);
	});

	routes.patch("/:username", guard, async (c) => {
		const body = await readJson(c, patchUserRequest);
		if (!body.ok) return body.response;
		const { db, now } = c.var.deps;
		const username = c.req.param("username").trim().toLowerCase();
		const existing = await getUser(db, username);
		if (!existing) return c.json({ error: "not_found" }, 404);
		const { role, disabled, sso_email, reason } = body.value;
		if (disabled === true && username === c.var.actor?.username) {
			return c.json({ error: "self_disable" }, 409);
		}
		const sameRole = role === undefined || role === existing.role;
		const sameState =
			disabled === undefined || disabled === (existing.disabledAt !== null);
		const sameSso = sso_email === undefined || sso_email === existing.ssoEmail;
		if (sameRole && sameState && sameSso) return c.json(toUser(existing));
		const ts = now();
		const ssoChanged = sso_email !== undefined;
		const action: AuditAction = ssoChanged
			? "user.sso_changed"
			: disabled === true
				? "user.disabled"
				: disabled === false
					? "user.enabled"
					: "user.role_changed";
		const set = {
			...(role !== undefined ? { role } : {}),
			...(disabled !== undefined ? { disabledAt: disabled ? ts : null } : {}),
			...(ssoChanged
				? { ssoEmail: sso_email, ssoIssuer: null, ssoSubject: null }
				: {}),
			updatedAt: ts,
		};
		const update = updateUserStmt(db, username, set, existing);
		const actor = c.var.actor?.username ?? /* istanbul ignore next */ "";
		const audit = auditInsertIfChanged(db, {
			actor,
			action,
			resourceType: "user",
			resourceId: username,
			reason,
			diff: {
				...(role !== undefined
					? { role: { from: existing.role, to: role } }
					: {}),
				...(disabled !== undefined ? { disabled } : {}),
				...(ssoChanged
					? { sso_email: { from: existing.ssoEmail, to: sso_email } }
					: {}),
			},
			at: ts,
		});
		const ssoApplied =
			sso_email === null
				? sql`sso_email IS NULL`
				: sql`sso_email = ${sso_email}`;
		let rows: UserRow[];
		try {
			[rows] = await db.batch([
				update,
				audit,
				...(disabled === true
					? revokeDisabledUserApiTokensStmts(db, {
							username,
							now: ts,
							actor,
							reason: reason ?? null,
						})
					: []),
				...(ssoChanged
					? [
							db
								.delete(sessions)
								.where(
									and(
										eq(sessions.username, username),
										sql`EXISTS (SELECT 1 FROM users WHERE username = ${username} AND ${ssoApplied} AND sso_issuer IS NULL AND sso_subject IS NULL)`,
									),
								),
							db
								.update(apiTokens)
								.set({ revokedAt: ts })
								.where(
									and(
										eq(apiTokens.username, username),
										isNull(apiTokens.revokedAt),
										sql`EXISTS (SELECT 1 FROM users WHERE username = ${username} AND ${ssoApplied} AND sso_issuer IS NULL AND sso_subject IS NULL)`,
									),
								),
						]
					: []),
			]);
		} catch (err) {
			if (!isUniqueViolation(err)) throw err;
			return c.json({ error: "sso_email_taken" }, 409);
		}
		const [row] = rows;
		if (!row) return c.json({ error: "last_admin" }, 409);
		if (disabled === true) {
			await db.batch([deleteUserSessionsStmt(db, username)]);
		}
		return c.json(toUser(row));
	});

	routes.post("/:username/password", guard, async (c) => {
		const body = await readJson(c, resetPasswordRequest);
		if (!body.ok) return body.response;
		const { db, now } = c.var.deps;
		const username = c.req.param("username").trim().toLowerCase();
		const existing = await getUser(db, username);
		if (!existing) return c.json({ error: "not_found" }, 404);
		const { password, reason } = body.value;
		if (password === username) {
			return c.json({ error: "password_equals_username" }, 400);
		}
		const ts = now();
		const passwordHash = await hashPassword(password);
		await db.batch([
			db
				.update(users)
				.set({ passwordHash, passwordChangedAt: ts, updatedAt: ts })
				.where(eq(users.username, username)),
			auditInsertIfChanged(db, {
				actor: c.var.actor?.username ?? /* istanbul ignore next */ "",
				action: "user.password_reset",
				resourceType: "user",
				resourceId: username,
				reason,
				diff: {},
				at: ts,
			}),
			deleteUserSessionsStmt(db, username),
			revokeUserApiTokensStmt(db, username, ts),
		]);
		return c.body(null, 204);
	});

	routes.route("/:username/tokens", apiTokenRoutes());

	return routes;
}
