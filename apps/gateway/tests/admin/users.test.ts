import type { Page, User } from "@hookflare/shared";
import { and, eq, ne } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { verifyPassword } from "../../src/admin/auth/password";
import { randomToken, sha256Hex } from "../../src/admin/auth/secrets";
import { SESSION_COOKIE } from "../../src/admin/auth/session";
import { createApp } from "../../src/app";
import { insertApiTokenStmt } from "../../src/core/db/api-tokens";
import { sessions, users } from "../../src/core/db/schema";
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

async function seedSsoUser(
	deps: Deps,
	username: string,
	opts: { role?: "admin" | "operator" | "viewer"; bound?: boolean } = {},
) {
	const now = deps.now();
	const email = `${username}@example.com`;
	await deps.db.insert(users).values({
		username,
		role: opts.role ?? "viewer",
		passwordHash: null,
		passwordChangedAt: null,
		ssoEmail: email,
		ssoIssuer: opts.bound ? "https://idp.example.com" : null,
		ssoSubject: opts.bound ? `sub-${username}` : null,
		createdAt: now,
		updatedAt: now,
		disabledAt: null,
	});
	return email;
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

	it("refuses to let an admin disable themselves", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("PATCH", `/users/${api.username}`, {
			disabled: true,
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "self_disable" });
	});

	it("counts a bound SSO admin as a proven admin for the last-admin rule", async () => {
		const deps = testDeps();
		const api = await soleAdmin(deps);
		const other = uniqueUsername("ssoadmin");
		await deps.db.insert(users).values({
			username: other,
			role: "admin",
			passwordHash: null,
			ssoEmail: "other@x.io",
			ssoIssuer: null,
			ssoSubject: null,
			createdAt: deps.now(),
			updatedAt: deps.now(),
			disabledAt: null,
		});
		const blocked = await api.request("PATCH", `/users/${api.username}`, {
			role: "viewer",
		});
		expect(blocked.status).toBe(409);
		expect(await blocked.json()).toEqual({ error: "last_admin" });
		await deps.db
			.update(users)
			.set({ ssoIssuer: "https://idp.example.com", ssoSubject: "sub-1" })
			.where(eq(users.username, other));
		const allowed = await api.request("PATCH", `/users/${api.username}`, {
			role: "viewer",
		});
		expect(allowed.status).toBe(200);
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

	it("creates an SSO-only user and refuses a duplicate sso_email", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const username = uniqueUsername("sso");
		const created = await api.request("POST", "/users", {
			username,
			role: "viewer",
			sso_email: "SSO-Only@X.io",
		});
		expect(created.status).toBe(201);
		expect(await created.json<User>()).toMatchObject({
			username,
			has_password: false,
			sso_email: "sso-only@x.io",
			sso_linked: false,
		});
		const dup = await api.request("POST", "/users", {
			username: uniqueUsername("other"),
			role: "viewer",
			sso_email: "sso-only@x.io",
		});
		expect(dup.status).toBe(409);
		expect(await dup.json()).toEqual({ error: "sso_email_taken" });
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

	it.each([[`${"a".repeat(250)}@x.io`], ["not-an-email"]])(
		"rejects an invalid sso_email %s with 400",
		async (sso_email) => {
			const deps = testDeps();
			const api = await adminApp(deps, { role: "admin" });
			const created = await api.request("POST", "/users", {
				username: uniqueUsername("bad"),
				role: "viewer",
				sso_email,
			});
			expect(created.status).toBe(400);
			const username = uniqueUsername("target");
			await api.request("POST", "/users", {
				username,
				role: "viewer",
				password: PASSWORD,
			});
			const patched = await api.request("PATCH", `/users/${username}`, {
				sso_email,
			});
			expect(patched.status).toBe(400);
		},
	);

	it("refuses to remove the only proven SSO identity", async () => {
		const deps = testDeps();
		await deps.db.delete(users);
		const pending = uniqueUsername("pending");
		const pendingEmail = await seedSsoUser(deps, pending, { role: "admin" });
		const bound = uniqueUsername("bound");
		const boundEmail = await seedSsoUser(deps, bound, {
			role: "admin",
			bound: true,
		});
		expect(pendingEmail).not.toBe(boundEmail);
		const boundSession = await userSession(deps, bound);
		const boundToken = await userToken(deps, bound);
		const remove = (body: unknown) =>
			cookieRequest(deps, boundSession, "PATCH", `/users/${bound}`, body);
		const res = await remove({ sso_email: null });
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "last_admin" });
		const [row] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, bound));
		expect(row.ssoEmail).toBe(boundEmail);
		expect(row.ssoSubject).not.toBeNull();
		expect((await cookieRequest(deps, boundSession, "GET", "/me")).status).toBe(
			200,
		);
		expect((await bearerRequest(deps, boundToken, "/me")).status).toBe(200);

		await deps.db
			.update(users)
			.set({
				ssoIssuer: "https://idp.example.com",
				ssoSubject: `sub-${pending}`,
			})
			.where(eq(users.username, pending));
		const allowed = await remove({ sso_email: null });
		expect(allowed.status).toBe(200);
		expect(await allowed.json<User>()).toMatchObject({
			sso_email: null,
			sso_linked: false,
		});
		expect((await cookieRequest(deps, boundSession, "GET", "/me")).status).toBe(
			401,
		);
		expect((await bearerRequest(deps, boundToken, "/me")).status).toBe(401);
		const [cleared] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, bound));
		expect(cleared.ssoEmail).toBeNull();
		expect(cleared.ssoSubject).toBeNull();
	});

	it("signs a user out everywhere and revokes tokens when SSO access changes", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const target = uniqueUsername("ssochg");
		await api.request("POST", "/users", {
			username: target,
			role: "viewer",
			password: PASSWORD,
		});
		const targetSession = await userSession(deps, target);
		const targetToken = await userToken(deps, target);
		const other = await adminApp(deps, { role: "viewer" });
		const otherSession = await userSession(deps, other.username);
		const otherToken = await userToken(deps, other.username);
		expect(
			(await cookieRequest(deps, targetSession, "GET", "/me")).status,
		).toBe(200);

		const res = await api.request("PATCH", `/users/${target}`, {
			sso_email: "changed@x.io",
			reason: "new idp",
		});
		expect(res.status).toBe(200);
		expect(await res.json<User>()).toMatchObject({
			sso_email: "changed@x.io",
			sso_linked: false,
		});
		expect(
			(await cookieRequest(deps, targetSession, "GET", "/me")).status,
		).toBe(401);
		expect((await bearerRequest(deps, targetToken, "/me")).status).toBe(401);
		expect((await cookieRequest(deps, otherSession, "GET", "/me")).status).toBe(
			200,
		);
		expect((await bearerRequest(deps, otherToken, "/me")).status).toBe(200);
		const [audit] = (await auditRows(deps, target)).filter(
			(a) => a.action === "user.sso_changed",
		);
		expect(audit).toMatchObject({ reason: "new idp" });
		expect(audit.diffJson).toMatchObject({
			sso_email: { from: null, to: "changed@x.io" },
		});
		const taken = await api.request("PATCH", `/users/${other.username}`, {
			sso_email: "changed@x.io",
		});
		expect(taken.status).toBe(409);
		expect(await taken.json()).toEqual({ error: "sso_email_taken" });
	});

	it("treats an unchanged sso_email as a no-op", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const target = uniqueUsername("same");
		const email = `${target}@example.com`;
		await api.request("POST", "/users", {
			username: target,
			role: "viewer",
			sso_email: ` ${email.toUpperCase()} `,
		});
		const before = await auditRows(deps, target);
		const token = await userSession(deps, target);
		const res = await api.request("PATCH", `/users/${target}`, {
			sso_email: email,
		});
		expect(res.status).toBe(200);
		expect((await cookieRequest(deps, token, "GET", "/me")).status).toBe(200);
		expect(await auditRows(deps, target)).toEqual(before);
	});

	it("keeps the binding when a role change repeats the current sso_email", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const target = uniqueUsername("rolesso");
		const email = await seedSsoUser(deps, target, { bound: true });
		const token = await userSession(deps, target);
		const res = await api.request("PATCH", `/users/${target}`, {
			role: "operator",
			sso_email: email,
		});
		expect(res.status).toBe(200);
		expect(await res.json<User>()).toMatchObject({
			role: "operator",
			sso_email: email,
			sso_linked: true,
		});
		const row = await getUser(deps.db, target);
		expect(row?.ssoSubject).toBe(`sub-${target}`);
		expect((await cookieRequest(deps, token, "GET", "/me")).status).toBe(200);
		const actions = (await auditRows(deps, target)).map((a) => a.action);
		expect(actions).toContain("user.role_changed");
		expect(actions).not.toContain("user.sso_changed");
	});

	it("keeps SSO access and binding across a password reset", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const target = uniqueUsername("keep");
		const email = `${target}@example.com`;
		await api.request("POST", "/users", {
			username: target,
			role: "viewer",
			password: PASSWORD,
			sso_email: email,
		});
		await deps.db
			.update(users)
			.set({ ssoIssuer: "https://idp.example.com", ssoSubject: "sub-keep" })
			.where(eq(users.username, target));
		const reset = await api.request("POST", `/users/${target}/password`, {
			password: NEW_PASSWORD,
		});
		expect(reset.status).toBe(204);
		const [row] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, target));
		expect(row.ssoEmail).toBe(email);
		expect(row.ssoSubject).toBe("sub-keep");
		expect(row.ssoIssuer).toBe("https://idp.example.com");
	});

	it("answers 500 when the SSO update batch fails for another reason", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const base = testDeps();
		const admin = await adminApp(base, { role: "admin" });
		const target = uniqueUsername("faulty");
		await adminApp(base, { username: target, role: "viewer" });
		const api = await adminApp(
			faultyDeps(base, { d1: [{ match: /update "users"/i }] }),
			{ username: admin.username },
		);
		try {
			const res = await api.request("PATCH", `/users/${target}`, {
				sso_email: "new@x.io",
			});
			expect(res.status).toBe(500);
		} finally {
			errorSpy.mockRestore();
		}
	});
});
