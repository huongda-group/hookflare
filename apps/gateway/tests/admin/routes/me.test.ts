import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword, verifyPassword } from "../../../src/admin/auth/password";
import { randomToken, sha256Hex } from "../../../src/admin/auth/secrets";
import { SESSION_COOKIE } from "../../../src/admin/auth/session";
import { meRoutes } from "../../../src/admin/routes/me";
import type { AppBindings } from "../../../src/app";
import { createApp } from "../../../src/app";
import {
	auditLogs,
	settings,
	ssoAllowedEmails,
	ssoProviders,
	users,
} from "../../../src/core/db/schema";
import { insertSessionStmt } from "../../../src/core/db/sessions";
import { getUser } from "../../../src/core/db/users";
import {
	PASSWORD_LOGIN_SETTING,
	upsertSetting,
} from "../../../src/core/settings";
import type { Deps } from "../../../src/deps";
import {
	adminApp,
	seedAdminProject,
	uniqueUsername,
} from "../../helpers/admin";
import { testDeps } from "../../helpers/deps";
import { denyAllLimiter, testEnv } from "../../helpers/env";

const ORIGIN = "https://hookflare.example.com";
const ADMIN_API = `${ORIGIN}/api/admin/v1`;
const PASSWORD = "correct-horse-battery";
const NEW_PASSWORD = "rotated-horse-battery";

async function setPassword(deps: Deps, username: string, password: string) {
	await deps.db
		.update(users)
		.set({ passwordHash: await hashPassword(password) })
		.where(eq(users.username, username));
}

function withCookie(deps: Deps, token: string, method = "GET", path = "/me") {
	return createApp({ createDeps: () => deps }).request(
		`${ADMIN_API}${path}`,
		{
			method,
			headers: {
				cookie: `${SESSION_COOKIE}=${token}`,
				origin: ORIGIN,
			},
		},
		deps.env,
	);
}

describe("GET /me", () => {
	it("returns the current actor's Me", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("GET", "/me");
		expect(res.status).toBe(200);
		const body = await res.json<{ username: string; role: string }>();
		expect(body).toMatchObject({ username: api.username, role: "admin" });
		expect(Array.isArray((body as { permissions?: unknown }).permissions)).toBe(
			true,
		);
	});

	it("reports password and SSO provider name", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "viewer" });
		const passwordMe = await api.request("GET", "/me");
		expect(await passwordMe.json()).toMatchObject({
			has_password: true,
			sso_provider_name: null,
		});
		const { newId } = await import("../../../src/core/ids");
		const { sealClientSecret } = await import(
			"../../../src/core/sso-providers"
		);
		const pid = newId("ssp", deps.now());
		const sealed = await sealClientSecret(deps.env, pid, "s3cr3t");
		await deps.db.insert(ssoProviders).values({
			id: pid,
			name: "Acme",
			issuer: "https://acme.example.com",
			clientId: "cid",
			clientSecretEnc: sealed.clientSecretEnc,
			clientSecretFingerprint: sealed.clientSecretFingerprint,
			enabled: true,
			createdAt: deps.now(),
			updatedAt: deps.now(),
		});
		await deps.db
			.insert(ssoAllowedEmails)
			.values({ providerId: pid, email: "a@x.io", createdAt: deps.now() });
		const username = uniqueUsername("sso");
		await deps.db.insert(users).values({
			username,
			role: "viewer",
			passwordHash: null,
			passwordChangedAt: null,
			ssoProviderId: pid,
			ssoSubject: "sub-1",
			ssoEmail: "a@x.io",
			createdAt: deps.now(),
			updatedAt: deps.now(),
			disabledAt: null,
		});
		const token = randomToken();
		await insertSessionStmt(deps.db, {
			idHash: await sha256Hex(token),
			username,
			now: deps.now(),
		});
		const ssoMe = await withCookie(deps, token);
		expect(await ssoMe.json()).toMatchObject({
			has_password: false,
			sso_provider_name: "Acme",
		});
	});
});

describe("POST /me/password", () => {
	beforeEach(seedAdminProject);
	afterEach(async () => {
		await testDeps()
			.db.delete(settings)
			.where(eq(settings.key, PASSWORD_LOGIN_SETTING.key));
		const { db } = testDeps();
		await db.delete(users).where(eq(users.ssoSubject, "sub-2"));
		await db
			.delete(ssoAllowedEmails)
			.where(eq(ssoAllowedEmails.email, "b@x.io"));
		await db.delete(ssoProviders).where(eq(ssoProviders.name, "Policy"));
	});
	it("returns 403 password_login_disabled while password login is off", async () => {
		const deps = testDeps();
		const { newId } = await import("../../../src/core/ids");
		const { sealClientSecret } = await import(
			"../../../src/core/sso-providers"
		);
		const pid = newId("ssp", deps.now());
		const sealed = await sealClientSecret(deps.env, pid, "s3cr3t");
		await deps.db.insert(ssoProviders).values({
			id: pid,
			name: "Policy",
			issuer: "https://policy.example.com",
			clientId: "cid",
			clientSecretEnc: sealed.clientSecretEnc,
			clientSecretFingerprint: sealed.clientSecretFingerprint,
			enabled: true,
			createdAt: deps.now(),
			updatedAt: deps.now(),
		});
		await deps.db
			.insert(ssoAllowedEmails)
			.values({ providerId: pid, email: "b@x.io", createdAt: deps.now() });
		const username = uniqueUsername("sso");
		await deps.db.insert(users).values({
			username,
			role: "admin",
			passwordHash: await hashPassword(PASSWORD),
			passwordChangedAt: null,
			ssoProviderId: pid,
			ssoSubject: "sub-2",
			ssoEmail: "b@x.io",
			createdAt: deps.now(),
			updatedAt: deps.now(),
			disabledAt: null,
		});
		await upsertSetting(
			deps.db,
			PASSWORD_LOGIN_SETTING.key,
			{ enabled: false },
			deps.now(),
		);
		const token = randomToken();
		await insertSessionStmt(deps.db, {
			idHash: await sha256Hex(token),
			username,
			now: deps.now(),
		});
		const before = await getUser(deps.db, username);
		const res = await withCookie(deps, token, "POST", "/me/password");
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "password_login_disabled" });
		const after = await getUser(deps.db, username);
		expect(after?.passwordHash).toBe(before?.passwordHash);
	});
	it("rejects a wrong current password with 401 and writes nothing", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		await setPassword(deps, api.username, PASSWORD);
		const before = await getUser(deps.db, api.username);

		const res = await api.request("POST", "/me/password", {
			current_password: "not-the-password",
			new_password: NEW_PASSWORD,
		});
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "wrong_password" });

		const after = await getUser(deps.db, api.username);
		expect(after?.passwordHash).toBe(before?.passwordHash);
		expect(after?.passwordChangedAt).toBe(before?.passwordChangedAt);
		expect(
			await deps.db
				.select()
				.from(auditLogs)
				.where(eq(auditLogs.action, "user.password_changed")),
		).toEqual([]);
	});

	it("keeps the current session and drops the callers other sessions", async () => {
		const deps = testDeps();
		const username = uniqueUsername("pw");
		const a = await adminApp(deps, { username, role: "admin" });
		const b = await adminApp(deps, { username, role: "admin" });
		await setPassword(deps, username, PASSWORD);
		expect((await a.request("GET", "/me")).status).toBe(200);
		expect((await b.request("GET", "/me")).status).toBe(200);

		const res = await a.request("POST", "/me/password", {
			current_password: PASSWORD,
			new_password: NEW_PASSWORD,
		});
		expect(res.status).toBe(204);

		expect((await a.request("GET", "/me")).status).toBe(200);
		expect((await b.request("GET", "/me")).status).toBe(401);

		const row = await getUser(deps.db, username);
		expect(row?.passwordChangedAt).not.toBeNull();
		expect(await verifyPassword(NEW_PASSWORD, row?.passwordHash ?? null)).toBe(
			true,
		);
		expect(await verifyPassword(PASSWORD, row?.passwordHash ?? null)).toBe(
			false,
		);

		const [audit] = await deps.db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.action, "user.password_changed"));
		expect(audit).toMatchObject({
			resourceType: "user",
			resourceId: username,
		});
		const diff = JSON.stringify(audit.diffJson);
		expect(diff).not.toContain("password");
		expect(diff).not.toContain("hash");
	});

	it("deletes every session of the caller when authenticated by a token", async () => {
		const deps = testDeps();
		const username = uniqueUsername("tok-user");
		const tokenApi = await adminApp(deps, { username, via: "token" });
		await setPassword(deps, username, PASSWORD);

		const sessionToken = randomToken();
		await insertSessionStmt(deps.db, {
			idHash: await sha256Hex(sessionToken),
			username,
			now: deps.now(),
		});
		expect((await withCookie(deps, sessionToken)).status).toBe(200);

		const res = await tokenApi.request("POST", "/me/password", {
			current_password: PASSWORD,
			new_password: NEW_PASSWORD,
		});
		expect(res.status).toBe(204);
		expect((await withCookie(deps, sessionToken)).status).toBe(401);
	});

	it("rejects a new password equal to the username", async () => {
		const deps = testDeps();
		const username = "admintwelve1";
		const api = await adminApp(deps, { username, role: "admin" });
		await setPassword(deps, username, PASSWORD);
		const res = await api.request("POST", "/me/password", {
			current_password: PASSWORD,
			new_password: username,
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "password_equals_username" });
	});

	it("rate-limits per username before PBKDF2 and returns 429 when rejected", async () => {
		const keys: string[] = [];
		const limiter = {
			limit: async ({ key }: { key: string }) => {
				keys.push(key);
				return { success: true };
			},
		} as unknown as RateLimit;
		const deps = testDeps({ env: testEnv({ LOGIN_LIMITER: limiter }) });
		const api = await adminApp(deps, { role: "viewer" });
		await setPassword(deps, api.username, PASSWORD);
		const ok = await api.request("POST", "/me/password", {
			current_password: "not-the-password",
			new_password: NEW_PASSWORD,
		});
		expect(ok.status).toBe(401);
		expect(keys).toEqual([`password:${api.username}`]);

		const denied = testDeps({
			env: testEnv({ LOGIN_LIMITER: denyAllLimiter }),
		});
		const blocked = await adminApp(denied, { role: "viewer" });
		await setPassword(denied, blocked.username, PASSWORD);
		const deriveSpy = vi.spyOn(crypto.subtle, "deriveBits");
		try {
			const res = await blocked.request("POST", "/me/password", {
				current_password: PASSWORD,
				new_password: NEW_PASSWORD,
			});
			expect(res.status).toBe(429);
			expect(await res.json()).toEqual({ error: "too_many_attempts" });
			expect(deriveSpy).not.toHaveBeenCalled();
		} finally {
			deriveSpy.mockRestore();
		}
		const row = await getUser(denied.db, blocked.username);
		expect(await verifyPassword(PASSWORD, row?.passwordHash ?? null)).toBe(
			true,
		);
	});

	it("rejects the change when an admin reset the password during verification", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "admin" });
		await setPassword(deps, api.username, PASSWORD);
		const realDeriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
		const deriveSpy = vi
			.spyOn(crypto.subtle, "deriveBits")
			.mockImplementationOnce(async (...args) => {
				await setPassword(deps, api.username, "reset-by-an-admin");
				return realDeriveBits(...args);
			});
		try {
			const res = await api.request("POST", "/me/password", {
				current_password: PASSWORD,
				new_password: NEW_PASSWORD,
			});
			expect(res.status).toBe(401);
			expect(await res.json()).toEqual({ error: "wrong_password" });
		} finally {
			deriveSpy.mockRestore();
		}
		const row = await getUser(deps.db, api.username);
		expect(
			await verifyPassword("reset-by-an-admin", row?.passwordHash ?? null),
		).toBe(true);
		expect(
			await deps.db
				.select()
				.from(auditLogs)
				.where(eq(auditLogs.resourceId, api.username)),
		).toEqual([]);
	});

	it("requires authentication", async () => {
		const deps = testDeps();
		const res = await createApp({ createDeps: () => deps }).request(
			`${ADMIN_API}/me/password`,
			{
				method: "POST",
				headers: { origin: ORIGIN, "content-type": "application/json" },
				body: JSON.stringify({
					current_password: PASSWORD,
					new_password: NEW_PASSWORD,
				}),
			},
			deps.env,
		);
		expect(res.status).toBe(401);
	});
	it("rejects an invalid body with 400 and keeps the password", async () => {
		const deps = testDeps();
		const api = await adminApp(deps, { role: "viewer" });
		await setPassword(deps, api.username, PASSWORD);
		const res = await api.request("POST", "/me/password", {
			current_password: PASSWORD,
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: "invalid_request" });
		const row = await getUser(deps.db, api.username);
		expect(await verifyPassword(PASSWORD, row?.passwordHash ?? null)).toBe(
			true,
		);
	});
});

describe("me routes without the auth middleware", () => {
	it("fail closed with 403 when no actor is set", async () => {
		const deps = testDeps();
		const app = new Hono<AppBindings>()
			.use(async (c, next) => {
				c.set("deps", deps);
				await next();
			})
			.route("/me", meRoutes());
		const me = await app.request("/me");
		expect(me.status).toBe(403);
		expect(await me.json()).toEqual({ error: "forbidden" });
		const pw = await app.request("/me/password", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				current_password: PASSWORD,
				new_password: NEW_PASSWORD,
			}),
		});
		expect(pw.status).toBe(403);
		expect(await pw.json()).toEqual({ error: "forbidden" });
	});
});
