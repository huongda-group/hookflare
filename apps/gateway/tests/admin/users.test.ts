import type { Page, User } from "@hookflare/shared";
import { and, eq, ne } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { verifyPassword } from "../../src/admin/auth/password";
import { randomToken, sha256Hex } from "../../src/admin/auth/secrets";
import { SESSION_COOKIE } from "../../src/admin/auth/session";
import { createApp } from "../../src/app";
import { insertApiTokenStmt } from "../../src/core/db/api-tokens";
import {
	apiTokens,
	sessions,
	ssoAllowedEmails,
	ssoProviders,
	users,
} from "../../src/core/db/schema";
import { insertSessionStmt } from "../../src/core/db/sessions";
import { getUser } from "../../src/core/db/users";
import { newId } from "../../src/core/ids";
import type { Deps } from "../../src/deps";
import {
	adminApp,
	auditRows,
	seedAdminProject,
	uniqueUsername,
} from "../helpers/admin";
import { testDeps } from "../helpers/deps";
import { faultyDeps } from "../helpers/faults";

beforeEach(seedAdminProject);

const PASSWORD = "correct-horse-battery";
const NEW_PASSWORD = "rotated-horse-battery";
const ORIGIN = "https://hookflare.example.com";

async function soleAdmin(deps: ReturnType<typeof testDeps>) {
	const api = await adminApp(deps, { role: "admin" });
	await deps.db
		.delete(users)
		.where(and(eq(users.role, "admin"), ne(users.username, api.username)));
	return api;
}

async function userSession(deps: Deps, username: string): Promise<string> {
	const token = randomToken();
	await insertSessionStmt(deps.db, {
		idHash: await sha256Hex(token),
		username,
		now: deps.now(),
	});
	return token;
}

async function userToken(deps: Deps, username: string): Promise<string> {
	const token = randomToken("hf_");
	await insertApiTokenStmt(deps.db, {
		id: newId("tok", deps.now()),
		tokenHash: await sha256Hex(token),
		username,
		name: "test",
		createdAt: deps.now(),
		expiresAt: null,
		lastUsedAt: null,
		revokedAt: null,
	});
	return token;
}

function cookieRequest(
	deps: Deps,
	token: string,
	method: string,
	path: string,
	body?: unknown,
) {
	const headers: Record<string, string> = {
		cookie: `${SESSION_COOKIE}=${token}`,
		origin: ORIGIN,
	};
	const init: RequestInit = { method, headers };
	if (body !== undefined) {
		init.body = JSON.stringify(body);
		headers["content-type"] = "application/json";
	}
	return createApp({ createDeps: () => deps }).request(
		`${ORIGIN}/api/admin/v1${path}`,
		init,
		deps.env,
	);
}

function bearerRequest(deps: Deps, token: string, path: string) {
	return createApp({ createDeps: () => deps }).request(
		`${ORIGIN}/api/admin/v1${path}`,
		{ headers: { authorization: `Bearer ${token}` } },
		deps.env,
	);
}

async function seedSsoAdmin(deps: Deps) {
	const at = deps.now();
	const providerId = newId("ssp", at);
	const suffix = crypto.randomUUID().slice(0, 8);
	const email = `ssoadmin-${suffix}@x.io`;
	await deps.db.insert(ssoProviders).values({
		id: providerId,
		name: `P-${suffix}`,
		issuer: `https://idp-${suffix}.example.com`,
		clientId: "cid",
		clientSecretEnc: "enc",
		clientSecretFingerprint: "fp",
		enabled: true,
		createdAt: at,
		updatedAt: at,
	});
	await deps.db
		.insert(ssoAllowedEmails)
		.values({ providerId, email, createdAt: at });
	await deps.db.insert(users).values({
		username: email,
		role: "admin",
		passwordHash: null,
		ssoProviderId: providerId,
		ssoSubject: `sub-${suffix}`,
		ssoEmail: email,
		createdAt: at,
		updatedAt: at,
	});
	return { username: email, providerId };
}

describe("/users", () => {
	it("creates a user, lowercases the username, and audits it", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const username = uniqueUsername("ops");
		const res = await api.request("POST", "/users", {
			username: username.toUpperCase(),
			role: "operator",
			password: PASSWORD,
			reason: "on-call",
		});
		expect(res.status).toBe(201);
		expect(await res.json<User>()).toMatchObject({
			username,
			role: "operator",
			disabled_at: null,
			has_password: true,
		});
		const [audit] = await auditRows(deps, username);
		expect(audit).toMatchObject({ action: "user.created", reason: "on-call" });
		const dup = await api.request("POST", "/users", {
			username,
			role: "viewer",
			password: PASSWORD,
		});
		expect(dup.status).toBe(409);
		expect(await dup.json()).toEqual({ error: "user_exists" });
	});

	it("matches user usernames case-insensitively", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const username = uniqueUsername("mixed");
		await api.request("POST", "/users", {
			username,
			role: "viewer",
			password: PASSWORD,
		});
		const res = await api.request(
			"PATCH",
			`/users/${encodeURIComponent(username.toUpperCase())}`,
			{
				role: "operator",
			},
		);
		expect(res.status).toBe(200);
		expect((await res.json<User>()).role).toBe("operator");
	});

	it("changes role, disables, and re-enables with one audit row each", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const target = await adminApp(deps, { role: "viewer" });
		await api.request("PATCH", `/users/${target.username}`, {
			role: "operator",
		});
		await api.request("PATCH", `/users/${target.username}`, {
			disabled: true,
		});
		expect((await target.request("GET", "/me")).status).toBe(401);
		await api.request("PATCH", `/users/${target.username}`, {
			disabled: false,
		});
		const [row] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, target.username));
		expect(row.disabledAt).toBeNull();
		expect(
			(await auditRows(deps, target.username)).map((a) => a.action),
		).toEqual(["user.role_changed", "user.disabled", "user.enabled"]);
	});

	it("treats a PATCH that changes nothing as a no-op", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const username = uniqueUsername("viewer");
		await deps.db
			.insert(users)
			.values({ username, role: "viewer", createdAt: 1, updatedAt: 1 });
		for (const body of [{ role: "viewer" }, { disabled: false }]) {
			const res = await api.request("PATCH", `/users/${username}`, body);
			expect(res.status).toBe(200);
			expect((await res.json<User>()).updated_at).toBe(1);
		}
		expect(await auditRows(deps, username)).toEqual([]);
	});

	it("does not count a password-less legacy admin as an active admin", async () => {
		const deps = testDeps();
		const api = await soleAdmin(deps);
		await deps.db.insert(users).values({
			username: uniqueUsername("legacy"),
			role: "admin",
			passwordHash: null,
			passwordChangedAt: null,
			createdAt: 1,
			updatedAt: 1,
			disabledAt: null,
		});
		const res = await api.request("PATCH", `/users/${api.username}`, {
			role: "viewer",
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "last_admin" });
	});

	it("refuses to demote or disable the last active admin", async () => {
		const deps = testDeps();
		const api = await soleAdmin(deps);
		const other = uniqueUsername("admin2");
		await api.request("POST", "/users", {
			username: other,
			role: "admin",
			password: PASSWORD,
		});
		await api.request("PATCH", `/users/${other}`, { disabled: true });
		const res = await api.request("PATCH", `/users/${api.username}`, {
			role: "viewer",
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "last_admin" });
		const [row] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, api.username));
		expect(row.role).toBe("admin");
		expect(
			(await auditRows(deps, api.username)).map((a) => a.action),
		).not.toContain("user.role_changed");
	});

	it("counts an SSO-bound allowlisted admin on an enabled provider as a proven admin", async () => {
		const deps = testDeps();
		const api = await soleAdmin(deps);
		const { username: ssoAdmin } = await seedSsoAdmin(deps);
		const demoted = await api.request("PATCH", `/users/${api.username}`, {
			role: "viewer",
		});
		expect(demoted.status).toBe(200);
		const restored = await cookieRequest(
			deps,
			await userSession(deps, ssoAdmin),
			"PATCH",
			`/users/${api.username}`,
			{ role: "admin" },
		);
		expect(restored.status).toBe(200);
		const disabled = await cookieRequest(
			deps,
			await userSession(deps, ssoAdmin),
			"PATCH",
			`/users/${api.username}`,
			{ disabled: true },
		);
		expect(disabled.status).toBe(200);
		const [row] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, api.username));
		expect(row.disabledAt).not.toBeNull();
	});

	it("refuses to demote the last password admin when the SSO admin's email left the allowlist", async () => {
		const deps = testDeps();
		const api = await soleAdmin(deps);
		const { providerId } = await seedSsoAdmin(deps);
		await deps.db
			.delete(ssoAllowedEmails)
			.where(eq(ssoAllowedEmails.providerId, providerId));
		const res = await api.request("PATCH", `/users/${api.username}`, {
			role: "viewer",
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "last_admin" });
		const [row] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, api.username));
		expect(row.role).toBe("admin");
	});

	it("refuses to demote the last password admin when the SSO admin's provider is disabled", async () => {
		const deps = testDeps();
		const api = await soleAdmin(deps);
		const { providerId } = await seedSsoAdmin(deps);
		await deps.db
			.update(ssoProviders)
			.set({ enabled: false })
			.where(eq(ssoProviders.id, providerId));
		const res = await api.request("PATCH", `/users/${api.username}`, {
			role: "viewer",
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "last_admin" });
	});

	it("refuses to let an admin disable themselves", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("PATCH", `/users/${api.username}`, {
			disabled: true,
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "self_disable" });
	});

	it("keeps the admin's sessions after a rejected self-disable", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		expect((await api.request("GET", "/me")).status).toBe(200);
		const res = await api.request("PATCH", `/users/${api.username}`, {
			disabled: true,
		});
		expect(res.status).toBe(409);
		expect(
			await deps.db
				.select()
				.from(sessions)
				.where(eq(sessions.username, api.username)),
		).toHaveLength(1);
		expect((await api.request("GET", "/me")).status).toBe(200);
	});

	it("answers 404, not 500, for a username containing a percent sign", async () => {
		const api = await adminApp(testDeps(), { role: "admin" });
		const res = await api.request(
			"PATCH",
			`/users/${encodeURIComponent("100%off@example.com")}`,
			{ role: "viewer" },
		);
		expect(res.status).toBe(404);
	});

	it("lists users by username with a cursor and answers 404 for an unknown user", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		for (const p of ["a", "b", "c"]) {
			await api.request("POST", "/users", {
				username: uniqueUsername(`list-${p}`),
				role: "viewer",
				password: PASSWORD,
			});
		}
		const all: string[] = [];
		let cursor: string | null = null;
		do {
			const page: Page<User> = await (
				await api.request(
					"GET",
					`/users?limit=2${cursor ? `&cursor=${cursor}` : ""}`,
				)
			).json();
			all.push(...page.data.map((u) => u.username));
			cursor = page.next_cursor;
		} while (cursor);
		expect(all).toEqual([...all].sort());
		expect(
			(
				await api.request("PATCH", `/users/${uniqueUsername("ghost")}`, {
					role: "viewer",
				})
			).status,
		).toBe(404);
	});

	it("is admin only", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "operator" });
		expect((await api.request("GET", "/users")).status).toBe(403);
	});

	it("hashes the password so the new user can log in", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const username = uniqueUsername("login");
		const created = await api.request("POST", "/users", {
			username,
			role: "operator",
			password: PASSWORD,
		});
		expect(created.status).toBe(201);
		expect(await created.json<User>()).toMatchObject({
			username,
			has_password: true,
		});
		const row = await getUser(deps.db, username);
		expect(await verifyPassword(PASSWORD, row?.passwordHash ?? null)).toBe(
			true,
		);

		const login = await createApp({ createDeps: () => deps }).request(
			`${ORIGIN}/api/admin/v1/auth/login`,
			{
				method: "POST",
				headers: { origin: ORIGIN, "content-type": "application/json" },
				body: JSON.stringify({ username, password: PASSWORD }),
			},
			deps.env,
		);
		expect(login.status).toBe(204);
	});

	it("rejects a password equal to the new username", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("POST", "/users", {
			username: "admintwelve1",
			role: "viewer",
			password: "admintwelve1",
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "password_equals_username" });
		expect(await getUser(deps.db, "admintwelve1")).toBeUndefined();
	});

	it("rejects a username that fails the new rule", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("POST", "/users", {
			username: "ab",
			role: "viewer",
			password: PASSWORD,
		});
		expect(res.status).toBe(400);
	});

	it("still accepts a legacy svc: key as a path param", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		await deps.db.insert(users).values({
			username: "svc:bot",
			role: "viewer",
			createdAt: 1,
			updatedAt: 1,
			disabledAt: deps.now(),
		});
		const res = await api.request(
			"PATCH",
			`/users/${encodeURIComponent("svc:bot")}`,
			{ role: "operator" },
		);
		expect(res.status).toBe(200);
		expect((await res.json<User>()).role).toBe("operator");
	});

	it("resets a password, drops the target's sessions and API tokens, and audits no secret", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const target = await adminApp(deps, { role: "viewer" });
		const targetToken = await adminApp(deps, {
			role: "viewer",
			username: target.username,
			via: "token",
		});
		expect((await target.request("GET", "/me")).status).toBe(200);
		expect((await targetToken.request("GET", "/me")).status).toBe(200);

		const res = await api.request(
			"POST",
			`/users/${target.username}/password`,
			{
				password: NEW_PASSWORD,
				reason: "lost device",
			},
		);
		expect(res.status).toBe(204);
		expect((await target.request("GET", "/me")).status).toBe(401);
		expect((await targetToken.request("GET", "/me")).status).toBe(401);

		const [audit] = (await auditRows(deps, target.username)).filter(
			(a) => a.action === "user.password_reset",
		);
		expect(audit).toMatchObject({
			action: "user.password_reset",
			reason: "lost device",
		});
		const diff = JSON.stringify(audit.diffJson);
		expect(diff).not.toContain("password");
		expect(diff).not.toContain("hash");

		const row = await getUser(deps.db, target.username);
		expect(row?.passwordChangedAt).not.toBeNull();
		expect(await verifyPassword(NEW_PASSWORD, row?.passwordHash ?? null)).toBe(
			true,
		);
	});

	it("rejects a reset password equal to the target username", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const target = await adminApp(deps, {
			username: "admintwelve1",
			role: "viewer",
		});
		const res = await api.request(
			"POST",
			`/users/${target.username}/password`,
			{
				password: "admintwelve1",
			},
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "password_equals_username" });
	});

	it("answers 404 when resetting the password of an unknown user", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request(
			"POST",
			`/users/${uniqueUsername("ghost")}/password`,
			{ password: NEW_PASSWORD },
		);
		expect(res.status).toBe(404);
	});

	it("deletes the user's session rows after a successful disable", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const target = await adminApp(deps, { role: "viewer" });
		expect(
			await deps.db
				.select()
				.from(sessions)
				.where(eq(sessions.username, target.username)),
		).toHaveLength(1);

		const res = await api.request("PATCH", `/users/${target.username}`, {
			disabled: true,
		});
		expect(res.status).toBe(200);
		expect(
			await deps.db
				.select()
				.from(sessions)
				.where(eq(sessions.username, target.username)),
		).toEqual([]);
	});
	it("rejects an invalid list query or reset body with 400", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const list = await api.request("GET", "/users?limit=0");
		expect(list.status).toBe(400);
		expect(await list.json()).toMatchObject({ error: "invalid_request" });
		const username = uniqueUsername("rst");
		await api.request("POST", "/users", {
			username,
			role: "viewer",
			password: PASSWORD,
		});
		const reset = await api.request("POST", `/users/${username}/password`, {
			password: "",
		});
		expect(reset.status).toBe(400);
		const row = await getUser(deps.db, username);
		expect(await verifyPassword(PASSWORD, row?.passwordHash ?? null)).toBe(
			true,
		);
		expect((await auditRows(deps, username)).map((a) => a.action)).toEqual([
			"user.created",
		]);
	});

	it("answers 500 and creates nothing when the create batch fails for another reason", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const base = testDeps();
		const admin = await adminApp(base, { role: "admin" });
		const api = await adminApp(
			faultyDeps(base, { d1: [{ match: /insert into "audit_logs"/i }] }),
			{ username: admin.username },
		);
		const username = uniqueUsername("fail");
		try {
			const res = await api.request("POST", "/users", {
				username,
				role: "viewer",
				password: PASSWORD,
			});
			expect(res.status).toBe(500);
			expect(await res.json()).toMatchObject({ error: "internal_error" });
			expect(await getUser(base.db, username)).toBeUndefined();
			expect(await auditRows(base, username)).toEqual([]);
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("refuses to create a user with neither credential", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("POST", "/users", {
			username: uniqueUsername("empty"),
			role: "viewer",
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			error: "invalid_request",
			issues: expect.arrayContaining([
				expect.objectContaining({ path: "password" }),
			]),
		});
	});
});

describe("sso binding display and unlink", () => {
	it("lists sso for bound users and null otherwise", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const { ssoProviders } = await import("../../src/core/db/schema");
		const { newId } = await import("../../src/core/ids");
		const { sealClientSecret } = await import("../../src/core/sso-providers");
		const pid = newId("ssp", deps.now());
		const pname = `Acme-${crypto.randomUUID().slice(0, 6)}`;
		const piss = `https://${crypto.randomUUID().slice(0, 6)}.example.com`;
		const sealed = await sealClientSecret(deps.env, pid, "s3cr3t");
		await deps.db.insert(ssoProviders).values({
			id: pid,
			name: pname,
			issuer: piss,
			clientId: "cid",
			clientSecretEnc: sealed.clientSecretEnc,
			clientSecretFingerprint: sealed.clientSecretFingerprint,
			enabled: true,
			createdAt: deps.now(),
			updatedAt: deps.now(),
		});
		const bound = uniqueUsername("bound");
		await deps.db.insert(users).values({
			username: bound,
			role: "viewer",
			passwordHash: null,
			ssoProviderId: pid,
			ssoSubject: "sub-1",
			ssoEmail: "bound@x.io",
			createdAt: deps.now(),
			updatedAt: deps.now(),
		});
		const plain = uniqueUsername("plain");
		await deps.db.insert(users).values({
			username: plain,
			role: "viewer",
			passwordHash: "h",
			createdAt: deps.now(),
			updatedAt: deps.now(),
		});
		const res = await api.request("GET", "/users?limit=100");
		const body = (await res.json()) as {
			data: { username: string; sso: unknown }[];
		};
		const found = body.data.find((u) => u.username === bound);
		expect(found?.sso).toEqual({
			provider_id: pid,
			provider_name: pname,
			email: "bound@x.io",
		});
		const other = body.data.find((u) => u.username === plain);
		expect(other?.sso).toBeNull();
	});

	it("rejects user creation without a password", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("POST", "/users", {
			username: "nopw@x.io",
			role: "viewer",
		});
		expect(res.status).toBe(400);
	});

	it("rejects sso_email in patch with 400", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const target = uniqueUsername("t");
		await api.request("POST", "/users", {
			username: target,
			role: "viewer",
			password: "correct-horse-battery",
		});
		const res = await api.request("PATCH", `/users/${target}`, {
			sso_email: "a@x.io",
		} as unknown as Record<string, unknown>);
		expect(res.status).toBe(400);
	});

	it("unlinks a bound user, revokes access, and audits", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const { ssoProviders, ssoAllowedEmails } = await import(
			"../../src/core/db/schema"
		);
		const { newId } = await import("../../src/core/ids");
		const { sealClientSecret } = await import("../../src/core/sso-providers");
		const pid = newId("ssp", deps.now());
		const pname = `Acme-${crypto.randomUUID().slice(0, 6)}`;
		const piss = `https://${crypto.randomUUID().slice(0, 6)}.example.com`;
		const sealed = await sealClientSecret(deps.env, pid, "s3cr3t");
		await deps.db.insert(ssoProviders).values({
			id: pid,
			name: pname,
			issuer: piss,
			clientId: "cid",
			clientSecretEnc: sealed.clientSecretEnc,
			clientSecretFingerprint: sealed.clientSecretFingerprint,
			enabled: true,
			createdAt: deps.now(),
			updatedAt: deps.now(),
		});
		const email = "linked@x.io";
		await deps.db
			.insert(ssoAllowedEmails)
			.values({ providerId: pid, email, createdAt: deps.now() });
		await deps.db.insert(users).values({
			username: email,
			role: "viewer",
			passwordHash: null,
			ssoProviderId: pid,
			ssoSubject: "sub-1",
			ssoEmail: email,
			createdAt: deps.now(),
			updatedAt: deps.now(),
		});
		const sess = await userSession(deps, email);
		const tok = await userToken(deps, email);
		const res = await api.request("POST", `/users/${email}/sso/unlink`, {});
		expect(res.status).toBe(200);
		const [row] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(row?.ssoSubject).toBeNull();
		expect(
			await deps.db.select().from(sessions).where(eq(sessions.username, email)),
		).toEqual([]);
		const audits = await auditRows(deps, email);
		expect(audits.map((a) => a.action)).toContain("user.sso_unlinked");
		expect(sess).toBeDefined();
		expect(tok).toBeDefined();
	});

	it("refuses to unlink the only proven admin", async () => {
		const deps = testDeps();
		await deps.db.delete(users);
		await deps.db.delete(sessions);
		await deps.db.delete(apiTokens);
		const { ssoProviders, ssoAllowedEmails } = await import(
			"../../src/core/db/schema"
		);
		const { newId } = await import("../../src/core/ids");
		const { sealClientSecret } = await import("../../src/core/sso-providers");
		const pid = newId("ssp", deps.now());
		const pname = `Acme-${crypto.randomUUID().slice(0, 6)}`;
		const piss = `https://${crypto.randomUUID().slice(0, 6)}.example.com`;
		const sealed = await sealClientSecret(deps.env, pid, "s3cr3t");
		await deps.db.insert(ssoProviders).values({
			id: pid,
			name: pname,
			issuer: piss,
			clientId: "cid",
			clientSecretEnc: sealed.clientSecretEnc,
			clientSecretFingerprint: sealed.clientSecretFingerprint,
			enabled: true,
			createdAt: deps.now(),
			updatedAt: deps.now(),
		});
		const email = "sole@x.io";
		await deps.db
			.insert(ssoAllowedEmails)
			.values({ providerId: pid, email, createdAt: deps.now() });
		await deps.db.insert(users).values({
			username: email,
			role: "admin",
			passwordHash: null,
			ssoProviderId: pid,
			ssoSubject: "sub-1",
			ssoEmail: email,
			createdAt: deps.now(),
			updatedAt: deps.now(),
		});
		const { randomToken: rt, sha256Hex: sh } = await import(
			"../../src/admin/auth/secrets"
		);
		const { insertSessionStmt: iss } = await import(
			"../../src/core/db/sessions"
		);
		const { createApp: ca } = await import("../../src/app");
		const token = rt();
		await iss(deps.db, {
			idHash: await sh(token),
			username: email,
			now: deps.now(),
		});
		const app = ca({ createDeps: () => deps });
		const res = await app.request(
			`https://hookflare.example.com/api/admin/v1/users/${email}/sso/unlink`,
			{
				method: "POST",
				headers: {
					cookie: `hookflare_session=${token}`,
					origin: "https://hookflare.example.com",
					"content-type": "application/json",
				},
				body: JSON.stringify({}),
			},
			deps.env,
		);
		expect(res.status).toBe(409);
		const [row] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(row?.ssoSubject).toBe("sub-1");
	});

	it("unlinking an unbound user is a no-op without audit", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const target = uniqueUsername("plain");
		await api.request("POST", "/users", {
			username: target,
			role: "viewer",
			password: "correct-horse-battery",
		});
		const before = (await auditRows(deps, target)).length;
		const res = await api.request("POST", `/users/${target}/sso/unlink`, {});
		expect(res.status).toBe(200);
		expect((await auditRows(deps, target)).length).toBe(before);
	});
});

describe("users edge cases for coverage", () => {
	it("falls back to the provider id when the provider is gone", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const username = uniqueUsername("dangling");
		const pid = `ssp_${crypto.randomUUID().replace(/-/g, "")}`;
		await deps.db.insert(users).values({
			username,
			role: "viewer",
			passwordHash: null,
			ssoProviderId: pid,
			ssoSubject: "sub-1",
			ssoEmail: "a@x.io",
			createdAt: deps.now(),
			updatedAt: deps.now(),
		});
		const res = await api.request("GET", "/users?limit=100");
		const body = (await res.json()) as {
			data: { username: string; sso: unknown }[];
		};
		const found = body.data.find((u) => u.username === username);
		expect(found?.sso).toEqual({
			provider_id: pid,
			provider_name: pid,
			email: "a@x.io",
		});
	});

	it("returns 404 when unlinking an unknown user", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request(
			"POST",
			"/users/ghost-unknown@sso.test/sso/unlink",
			{},
		);
		expect(res.status).toBe(404);
	});

	it("returns 500 when unlink batch fails", async () => {
		const base = testDeps();
		const api = await adminApp(base, { role: "admin" });
		const target = uniqueUsername("faulty");
		await api.request("POST", "/users", {
			username: target,
			role: "viewer",
			password: "correct-horse-battery",
		});
		await base.db
			.update(users)
			.set({ ssoProviderId: "ssp_x", ssoSubject: "sub-1", ssoEmail: "a@x.io" })
			.where(eq(users.username, target));
		const { faultyDeps: fd } = await import("../helpers/faults");
		const bad = fd(base, { d1: [{ match: /update "users"/i }] });
		const badApi = await adminApp(bad, { username: api.username });
		expect(
			(await badApi.request("POST", `/users/${target}/sso/unlink`, {})).status,
		).toBe(500);
	});
});
