import {
	createSsoProviderRequest,
	normalizeAllowlist,
	operateRequest,
	patchSsoProviderRequest,
	putSsoAllowlistRequest,
	type SsoAllowlist,
	type SsoProvider,
} from "@hookflare/shared";
import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { SecretKeyError, secretFingerprint } from "../../core/crypto";
import {
	lastAdminGuardStmt,
	revokeUsersAccessStmts,
} from "../../core/db/credential";
import {
	isLastAdminGuardViolation,
	isUniqueViolation,
} from "../../core/db/errors";
import {
	type SsoProviderRow,
	ssoAllowedEmails,
	ssoProviders,
	users,
} from "../../core/db/schema";
import {
	getSsoProvider,
	listAllowedEmails,
	listSsoProviders,
} from "../../core/db/sso-providers";
import { newId } from "../../core/ids";
import { sealClientSecret } from "../../core/sso-providers";
import { requirePermission } from "../auth/permission";
import { auditStmt, readJson, readOptionalJson } from "../http";
import { ssoPolicyRoutes } from "./sso-policy";

type RowWithCounts = SsoProviderRow & {
	allowedEmailCount: number;
	boundUserCount: number;
};

export function toSsoProvider(row: RowWithCounts): SsoProvider {
	return {
		id: row.id,
		name: row.name,
		issuer: row.issuer,
		client_id: row.clientId,
		client_secret_fingerprint: row.clientSecretFingerprint,
		enabled: row.enabled,
		allowed_email_count: row.allowedEmailCount,
		bound_user_count: row.boundUserCount,
		created_at: row.createdAt,
		updated_at: row.updatedAt,
	};
}

async function countsFor(
	db: Parameters<typeof getSsoProvider>[0],
	id: string,
): Promise<{ allowed: number; bound: number }> {
	const allowed = await listAllowedEmails(db, id);
	const boundRows = await db
		.select({ username: users.username })
		.from(users)
		.where(eq(users.ssoProviderId, id))
		.all();
	return { allowed: allowed.length, bound: boundRows.length };
}

async function trySealClientSecret(
	env: Parameters<typeof sealClientSecret>[0],
	providerId: string,
	secret: string,
): Promise<Awaited<ReturnType<typeof sealClientSecret>> | null> {
	try {
		return await sealClientSecret(env, providerId, secret);
	} catch (err) {
		if (err instanceof SecretKeyError) return null;
		throw err;
	}
}

const SECRETS_KEY_UNAVAILABLE = { error: "secrets_key_unavailable" } as const;

export function ssoProviderRoutes() {
	const routes = new Hono();
	const guard = requirePermission("users.manage");

	routes.route("/policy", ssoPolicyRoutes());

	routes.get("/", guard, async (c) => {
		const rows = await listSsoProviders(c.var.deps.db);
		return c.json({ data: rows.map(toSsoProvider) });
	});

	routes.post("/", guard, async (c) => {
		const body = await readJson(c, createSsoProviderRequest);
		if (!body.ok) return body.response;
		const { db, env, now } = c.var.deps;
		const v = body.value;
		const at = now();
		const id = newId("ssp", at);
		const sealed = await trySealClientSecret(env, id, v.client_secret);
		if (!sealed) return c.json(SECRETS_KEY_UNAVAILABLE, 503);
		try {
			await db.batch([
				db.insert(ssoProviders).values({
					id,
					name: v.name,
					issuer: v.issuer,
					clientId: v.client_id,
					clientSecretEnc: sealed.clientSecretEnc,
					clientSecretFingerprint: sealed.clientSecretFingerprint,
					enabled: v.enabled,
					createdAt: at,
					updatedAt: at,
				}),
				auditStmt(c, {
					action: "sso_provider.created",
					resourceType: "sso_provider",
					resourceId: id,
					reason: v.reason,
					diff: {
						name: v.name,
						issuer: v.issuer,
						client_id: v.client_id,
						enabled: v.enabled,
						fingerprint: sealed.clientSecretFingerprint,
					},
				}),
			]);
		} catch (err) {
			if (isUniqueViolation(err))
				return c.json({ error: "sso_provider_exists" }, 409);
			throw err;
		}
		return c.json(
			toSsoProvider({
				id,
				name: v.name,
				issuer: v.issuer,
				clientId: v.client_id,
				clientSecretEnc: sealed.clientSecretEnc,
				clientSecretFingerprint: sealed.clientSecretFingerprint,
				enabled: v.enabled,
				createdAt: at,
				updatedAt: at,
				allowedEmailCount: 0,
				boundUserCount: 0,
			}),
			201,
		);
	});

	routes.patch("/:id", guard, async (c) => {
		const body = await readJson(c, patchSsoProviderRequest);
		if (!body.ok) return body.response;
		const { db, env, now } = c.var.deps;
		const id = c.req.param("id");
		const before = await getSsoProvider(db, id);
		if (!before) return c.json({ error: "not_found" }, 404);
		const v = body.value;
		if (v.issuer !== undefined && v.issuer !== before.issuer) {
			return c.json({ error: "invalid_request" }, 400);
		}
		const at = Math.max(now(), before.updatedAt + 1);
		const diff: Record<string, { from: unknown; to: unknown }> = {};
		let clientSecretEnc = before.clientSecretEnc;
		let clientSecretFingerprint = before.clientSecretFingerprint;
		if (v.name !== undefined && v.name !== before.name) {
			diff.name = { from: before.name, to: v.name };
		}
		if (v.client_id !== undefined && v.client_id !== before.clientId) {
			diff.client_id = { from: before.clientId, to: v.client_id };
		}
		if (v.client_secret !== undefined) {
			const fp = await secretFingerprint(v.client_secret);
			if (fp !== before.clientSecretFingerprint) {
				const sealed = await trySealClientSecret(env, id, v.client_secret);
				if (!sealed) return c.json(SECRETS_KEY_UNAVAILABLE, 503);
				clientSecretEnc = sealed.clientSecretEnc;
				clientSecretFingerprint = sealed.clientSecretFingerprint;
				diff.fingerprint = {
					from: before.clientSecretFingerprint,
					to: sealed.clientSecretFingerprint,
				};
			}
		}
		const enabling = v.enabled !== undefined && v.enabled !== before.enabled;
		if (enabling) {
			diff.enabled = { from: before.enabled, to: v.enabled };
		}
		if (Object.keys(diff).length === 0) {
			const counts = await countsFor(db, id);
			return c.json(
				toSsoProvider({
					...before,
					allowedEmailCount: counts.allowed,
					boundUserCount: counts.bound,
				}),
			);
		}
		const after = {
			...before,
			...(diff.name ? { name: v.name as string } : {}),
			...(diff.client_id ? { clientId: v.client_id as string } : {}),
			clientSecretEnc,
			clientSecretFingerprint,
			...(enabling ? { enabled: v.enabled as boolean } : {}),
			updatedAt: at,
		};
		const disabling = before.enabled === true && v.enabled === false;
		try {
			if (disabling) {
				await db.batch([
					...revokeUsersAccessStmts(db, {
						usersWhere: eq(users.ssoProviderId, id),
						now: at,
					}),
					db.update(ssoProviders).set(after).where(eq(ssoProviders.id, id)),
					auditStmt(c, {
						action: "sso_provider.updated",
						resourceType: "sso_provider",
						resourceId: id,
						reason: v.reason,
						diff,
					}),
					lastAdminGuardStmt(db),
				]);
			} else {
				await db.batch([
					db.update(ssoProviders).set(after).where(eq(ssoProviders.id, id)),
					auditStmt(c, {
						action: "sso_provider.updated",
						resourceType: "sso_provider",
						resourceId: id,
						reason: v.reason,
						diff,
					}),
				]);
			}
		} catch (err) {
			if (isUniqueViolation(err))
				return c.json({ error: "sso_provider_exists" }, 409);
			if (isLastAdminGuardViolation(err))
				return c.json({ error: "last_admin" }, 409);
			throw err;
		}
		const counts = await countsFor(db, id);
		const fresh = (await getSsoProvider(db, id))!;
		return c.json(
			toSsoProvider({
				...fresh,
				allowedEmailCount: counts.allowed,
				boundUserCount: counts.bound,
			}),
		);
	});

	routes.delete("/:id", guard, async (c) => {
		const reasonBody = await readOptionalJson(c, operateRequest);
		if (!reasonBody.ok) return reasonBody.response;
		const { db, now } = c.var.deps;
		const id = c.req.param("id");
		const before = await getSsoProvider(db, id);
		if (!before) return c.json({ error: "not_found" }, 404);
		const at = now();
		const bound = await db
			.select({ username: users.username })
			.from(users)
			.where(eq(users.ssoProviderId, id))
			.all();
		try {
			await db.batch([
				...revokeUsersAccessStmts(db, {
					usersWhere: eq(users.ssoProviderId, id),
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
					.where(eq(users.ssoProviderId, id)),
				db.delete(ssoAllowedEmails).where(eq(ssoAllowedEmails.providerId, id)),
				db.delete(ssoProviders).where(eq(ssoProviders.id, id)),
				auditStmt(c, {
					action: "sso_provider.deleted",
					resourceType: "sso_provider",
					resourceId: id,
					reason: reasonBody.value.reason,
					diff: {
						name: before.name,
						issuer: before.issuer,
						unbound_users: bound.length,
					},
				}),
				lastAdminGuardStmt(db),
			]);
		} catch (err) {
			if (isLastAdminGuardViolation(err))
				return c.json({ error: "last_admin" }, 409);
			throw err;
		}
		return c.body(null, 204);
	});

	routes.get("/:id/emails", guard, async (c) => {
		const id = c.req.param("id");
		const before = await getSsoProvider(c.var.deps.db, id);
		if (!before) return c.json({ error: "not_found" }, 404);
		const emails = await listAllowedEmails(c.var.deps.db, id);
		return c.json({ emails } satisfies SsoAllowlist);
	});

	routes.put("/:id/emails", guard, async (c) => {
		const body = await readJson(c, putSsoAllowlistRequest);
		if (!body.ok) return body.response;
		const { db, now } = c.var.deps;
		const id = c.req.param("id");
		const before = await getSsoProvider(db, id);
		if (!before) return c.json({ error: "not_found" }, 404);
		const { emails, invalid } = normalizeAllowlist(body.value.emails);
		if (invalid.length > 0) {
			return c.json({ error: "invalid_request", invalid }, 400);
		}
		const current = await listAllowedEmails(db, id);
		const currentSet = new Set(current);
		const nextSet = new Set(emails);
		const added = emails.filter((e) => !currentSet.has(e));
		const removed = current.filter((e) => !nextSet.has(e));
		if (added.length === 0 && removed.length === 0) {
			return c.json({ emails: current } satisfies SsoAllowlist);
		}
		const at = now();
		const removedJson = JSON.stringify(removed);
		const addedJson = JSON.stringify(added);
		try {
			await db.batch([
				...revokeUsersAccessStmts(db, {
					usersWhere: sql`${users.ssoProviderId} = ${id} AND ${users.ssoEmail} IN (SELECT value FROM json_each(${removedJson}))`,
					now: at,
				}),
				db
					.delete(ssoAllowedEmails)
					.where(
						and(
							eq(ssoAllowedEmails.providerId, id),
							sql`${ssoAllowedEmails.email} IN (SELECT value FROM json_each(${removedJson}))`,
						),
					),
				db.insert(ssoAllowedEmails).select(
					db
						.select({
							providerId: sql<string>`${id}`.as("provider_id"),
							email: sql<string>`value`.as("email"),
							createdAt: sql<number>`${at}`.as("created_at"),
						})
						.from(sql`json_each(${addedJson})`),
				),
				auditStmt(c, {
					action: "sso_provider.emails_changed",
					resourceType: "sso_provider",
					resourceId: id,
					reason: body.value.reason,
					diff: { added, removed },
				}),
				lastAdminGuardStmt(db),
			]);
		} catch (err) {
			if (isUniqueViolation(err)) return c.json({ error: "conflict" }, 409);
			if (isLastAdminGuardViolation(err))
				return c.json({ error: "last_admin" }, 409);
			throw err;
		}
		const fresh = await listAllowedEmails(db, id);
		return c.json({ emails: fresh } satisfies SsoAllowlist);
	});

	return routes;
}
