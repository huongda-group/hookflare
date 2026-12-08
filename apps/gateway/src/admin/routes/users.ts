import {
	createUserRequest,
	type Page,
	pageQuery,
	patchUserRequest,
	resetPasswordRequest,
	type User,
} from "@hookflare/shared";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { AppBindings } from "../../app";
import { auditInsertIfChanged } from "../../core/audit";
import {
	revokeDisabledUserApiTokensStmts,
	revokeUserApiTokensStmt,
} from "../../core/db/api-tokens";
import {
	lastAdminGuardStmt,
	revokeUsersAccessStmts,
} from "../../core/db/credential";
import {
	isLastAdminGuardViolation,
	isUniqueViolation,
} from "../../core/db/errors";
import type { UserRow } from "../../core/db/schema";
import { ssoProviders, users } from "../../core/db/schema";
import { deleteUserSessionsStmt } from "../../core/db/sessions";
import { getUser, listUsers, updateUserStmt } from "../../core/db/users";
import { hashPassword } from "../auth/password";
import { requirePermission } from "../auth/permission";
import { auditStmt, readJson, readQuery } from "../http";
import { apiTokenRoutes } from "./api-tokens";

function toUser(r: UserRow, providerNames: ReadonlyMap<string, string>): User {
	return {
		username: r.username,
		role: r.role,
		created_at: r.createdAt,
		updated_at: r.updatedAt,
		disabled_at: r.disabledAt,
		has_password: r.passwordHash !== null,
		sso:
			r.ssoSubject !== null && r.ssoProviderId !== null && r.ssoEmail !== null
				? {
						provider_id: r.ssoProviderId,
						provider_name:
							providerNames.get(r.ssoProviderId) ?? r.ssoProviderId,
						email: r.ssoEmail,
					}
				: null,
	};
}

async function providerNameMap(
	db: Parameters<typeof listUsers>[0],
): Promise<Map<string, string>> {
	const rows = await db
		.select({ id: ssoProviders.id, name: ssoProviders.name })
		.from(ssoProviders)
		.all();
	return new Map(rows.map((r) => [r.id, r.name]));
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
		const names = await providerNameMap(c.var.deps.db);
		return c.json({
			data: page.map((r) => toUser(r, names)),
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
		if (v.password === v.username) {
			return c.json({ error: "password_equals_username" }, 400);
		}
		const passwordHash = await hashPassword(v.password);
		const row: UserRow = {
			username: v.username,
			role: v.role,
			passwordHash,
			passwordChangedAt: ts,
			ssoProviderId: null,
			ssoEmail: null,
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
			return c.json({ error: "user_exists" }, 409);
		}
		const names = await providerNameMap(db);
		return c.json(toUser(row, names), 201);
	});

	routes.patch("/:username", guard, async (c) => {
		const body = await readJson(c, patchUserRequest);
		if (!body.ok) return body.response;
		const { db, now } = c.var.deps;
		const username = c.req.param("username").trim().toLowerCase();
		const existing = await getUser(db, username);
		if (!existing) return c.json({ error: "not_found" }, 404);
		const { role, disabled, reason } = body.value;
		if (disabled === true && username === c.var.actor?.username) {
			return c.json({ error: "self_disable" }, 409);
		}
		const sameRole = role === undefined || role === existing.role;
		const sameState =
			disabled === undefined || disabled === (existing.disabledAt !== null);
		if (sameRole && sameState) {
			const names = await providerNameMap(db);
			return c.json(toUser(existing, names));
		}
		const ts = now();
		const action =
			disabled === true
				? "user.disabled"
				: disabled === false
					? "user.enabled"
					: "user.role_changed";
		const set = {
			...(role !== undefined ? { role } : {}),
			...(disabled !== undefined ? { disabledAt: disabled ? ts : null } : {}),
			updatedAt: ts,
		};
		const update = updateUserStmt(db, username, set);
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
			},
			at: ts,
		});
		const [rows] = await db.batch([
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
		]);
		const [row] = rows;
		if (!row) return c.json({ error: "last_admin" }, 409);
		if (disabled === true) {
			await db.batch([deleteUserSessionsStmt(db, username)]);
		}
		const names = await providerNameMap(db);
		return c.json(toUser(row, names));
	});

	routes.post("/:username/sso/unlink", guard, async (c) => {
		const { db, now } = c.var.deps;
		const username = c.req.param("username").trim().toLowerCase();
		const existing = await getUser(db, username);
		if (!existing) return c.json({ error: "not_found" }, 404);
		if (existing.ssoSubject === null || existing.ssoProviderId === null) {
			const names = await providerNameMap(db);
			return c.json(toUser(existing, names));
		}
		const at = now();
		const providerId = existing.ssoProviderId;
		const email = existing.ssoEmail;
		try {
			const [revoked, cleared] = await db.batch([
				...revokeUsersAccessStmts(db, {
					usersWhere: eq(users.username, username),
					now: at,
				}),
				db
					.update(users)
					.set({
						ssoProviderId: null,
						ssoSubject: null,
						ssoEmail: null,
						updatedAt: at,
					})
					.where(eq(users.username, username)),
				auditInsertIfChanged(db, {
					actor:
						c.var.actor?.username ?? /* istanbul ignore next -- @preserve */ "",
					action: "user.sso_unlinked",
					resourceType: "user",
					resourceId: username,
					at,
					diff: { provider_id: providerId, email },
				}),
				lastAdminGuardStmt(db),
			]);
			void revoked;
			void cleared;
		} catch (err) {
			if (isLastAdminGuardViolation(err))
				return c.json({ error: "last_admin" }, 409);
			throw err;
		}
		const names = await providerNameMap(db);
		return c.json(
			toUser(
				{
					...existing,
					ssoProviderId: null,
					ssoSubject: null,
					ssoEmail: null,
					updatedAt: at,
				},
				names,
			),
		);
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
