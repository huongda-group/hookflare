import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword, verifyPassword } from "../../../src/admin/auth/password";
import { TURNSTILE_TEST_SECRET } from "../../../src/admin/auth/turnstile";
import { createApp } from "../../../src/app";
import {
	apiTokens,
	auditLogs,
	sessions,
	settings,
	ssoAllowedEmails,
	ssoProviders,
	users,
} from "../../../src/core/db/schema";
import { getUser } from "../../../src/core/db/users";
import {
	PASSWORD_LOGIN_SETTING,
	upsertSetting,
} from "../../../src/core/settings";
import type { Deps } from "../../../src/deps";
import { testDeps } from "../../helpers/deps";
import { denyAllLimiter, testEnv } from "../../helpers/env";

const realDeriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
const deriveSpy = vi.spyOn(crypto.subtle, "deriveBits");

const ORIGIN = "https://hookflare.example.com";
const LOCALHOST = "http://localhost:8787";
const ADMIN_API = (host: string) => `${host}/api/admin/v1`;
const PASSWORD = "correct-horse-battery";

const shared = testDeps();
beforeEach(async () => {
	deriveSpy.mockClear();
	await shared.db.delete(auditLogs);
	await shared.db.delete(sessions);
	await shared.db.delete(apiTokens);
	await shared.db.delete(users);
	await shared.db.delete(ssoAllowedEmails);
	await shared.db.delete(ssoProviders);
});

afterEach(async () => {
	await shared.db
		.delete(settings)
		.where(eq(settings.key, PASSWORD_LOGIN_SETTING.key));
});

function disablePasswordLogin(deps: Deps) {
	return upsertSetting(
		deps.db,
		PASSWORD_LOGIN_SETTING.key,
		{ enabled: false },
		deps.now(),
	);
}

type RequestOpts = {
	body?: unknown;
	rawBody?: string;
	headers?: Record<string, string>;
	origin?: string | null;
	host?: string;
};

function request(
	deps: Deps,
	method: string,
	path: string,
	opts: RequestOpts = {},
) {
	const host = opts.host ?? ORIGIN;
	const headers: Record<string, string> = { ...opts.headers };
	const origin = opts.origin === undefined ? new URL(host).origin : opts.origin;
	if (origin !== null) headers.origin = origin;
	const init: RequestInit = { method, headers };
	if (opts.rawBody !== undefined) {
		init.body = opts.rawBody;
		headers["content-type"] ??= "application/json";
	} else if (opts.body !== undefined) {
		init.body = JSON.stringify(opts.body);
		headers["content-type"] = "application/json";
	}
	return createApp({ createDeps: () => deps }).request(
		`${ADMIN_API(host)}${path}`,
		init,
		deps.env,
	);
}

async function seedUser(
	deps: Deps,
	row: Partial<typeof users.$inferInsert> & { username: string },
) {
	const now = deps.now();
	await deps.db.insert(users).values({
		role: "admin",
		passwordHash: null,
		passwordChangedAt: null,
		createdAt: now,
		updatedAt: now,
		disabledAt: null,
		...row,
	});
}

async function seedAdmin(deps: Deps, password = PASSWORD, username = "admin") {
	await seedUser(deps, {
		username,
		role: "admin",
		passwordHash: await hashPassword(password),
	});
}

function cookieOf(res: Response): string {
	return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

function recordingLimiter() {
	const keys: string[] = [];
	const limit = vi.fn(async ({ key }: { key: string }) => {
		keys.push(key);
		return { success: true };
	});
	return { keys, limit, limiter: { limit } as unknown as RateLimit };
}

describe("GET /auth/state", () => {
	it("reports setup required on an empty DB with no providers", async () => {
		const deps = testDeps();
		const res = await request(deps, "GET", "/auth/state");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			setup_required: true,
			turnstile_site_key: null,
			sso_providers: [],
			password_login: true,
		});
	});

	it("reports password_login false when the setting is off", async () => {
		const deps = testDeps();
		await disablePasswordLogin(deps);
		const res = await request(deps, "GET", "/auth/state");
		expect(await res.json()).toMatchObject({ password_login: false });
	});

	it("lists only enabled providers sorted by name", async () => {
		const deps = testDeps();
		const { sealClientSecret } = await import(
			"../../../src/core/sso-providers"
		);
		const { newId } = await import("../../../src/core/ids");
		const now = deps.now();
		const ids: Record<string, string> = {};
		for (const [name, enabled] of [
			["Zulu", true],
			["Alpha", true],
			["Middle", false],
		] as const) {
			const id = newId("ssp", now);
			ids[name] = id;
			const sealed = await sealClientSecret(deps.env, id, "s3cr3t");
			await deps.db.insert(ssoProviders).values({
				id,
				name,
				issuer: `https://${name.toLowerCase()}.example.com`,
				clientId: "cid",
				clientSecretEnc: sealed.clientSecretEnc,
				clientSecretFingerprint: sealed.clientSecretFingerprint,
				enabled,
				createdAt: now,
				updatedAt: now,
			});
		}
		const res = await request(deps, "GET", "/auth/state");
		expect(await res.json()).toEqual({
			setup_required: true,
			turnstile_site_key: null,
			sso_providers: [
				{ id: ids.Alpha, name: "Alpha" },
				{ id: ids.Zulu, name: "Zulu" },
			],
			password_login: true,
		});
	});

	it("keeps setup closed for an SSO-bound user of a disabled provider", async () => {
		const deps = testDeps();
		const { newId } = await import("../../../src/core/ids");
		const { sealClientSecret } = await import(
			"../../../src/core/sso-providers"
		);
		const now = deps.now();
		const pid = newId("ssp", now);
		const sealed = await sealClientSecret(deps.env, pid, "s3cr3t");
		await deps.db.insert(ssoProviders).values({
			id: pid,
			name: "Off",
			issuer: "https://off.example.com",
			clientId: "cid",
			clientSecretEnc: sealed.clientSecretEnc,
			clientSecretFingerprint: sealed.clientSecretFingerprint,
			enabled: false,
			createdAt: now,
			updatedAt: now,
		});
		await seedUser(deps, {
			username: "bound@x.io",
			role: "admin",
			passwordHash: null,
			ssoProviderId: pid,
			ssoSubject: "sub-1",
			ssoEmail: "bound@x.io",
		});
		const res = await request(deps, "GET", "/auth/state");
		expect(await res.json()).toEqual({
			setup_required: false,
			turnstile_site_key: null,
			sso_providers: [],
			password_login: true,
		});
	});

	it("reports setup required when only password-less rows exist", async () => {
		const deps = testDeps();
		await seedUser(deps, { username: "legacy", role: "operator" });
		const res = await request(deps, "GET", "/auth/state");
		expect(await res.json()).toEqual({
			setup_required: true,
			turnstile_site_key: null,
			sso_providers: [],
			password_login: true,
		});
	});

	it("reports setup closed once a password exists", async () => {
		const deps = testDeps();
		await seedAdmin(deps);
		const res = await request(deps, "GET", "/auth/state");
		expect(await res.json()).toEqual({
			setup_required: false,
			turnstile_site_key: null,
			sso_providers: [],
			password_login: true,
		});
		const setup = await request(deps, "POST", "/auth/setup", {
			body: { username: "another-admin", password: PASSWORD },
		});
		expect(setup.status).toBe(409);
		expect(await setup.json()).toEqual({ error: "setup_closed" });
	});

	it("lets password setup succeed on a fresh DB", async () => {
		const deps = testDeps();
		const res = await request(deps, "POST", "/auth/setup", {
			body: { username: "admin", password: PASSWORD },
		});
		expect(res.status).toBe(201);
	});

	it("exposes the Turnstile site key in state when on", async () => {
		const deps = testDeps({
			env: testEnv({
				TURNSTILE_SITE_KEY: "site",
				TURNSTILE_SECRET_KEY: "secret",
			}),
		});
		const res = await request(deps, "GET", "/auth/state");
		expect(await res.json()).toEqual({
			setup_required: true,
			turnstile_site_key: "site",
			sso_providers: [],
			password_login: true,
		});
	});
});

describe("POST /auth/setup", () => {
	it("rejects an unknown field with 400", async () => {
		const deps = testDeps();
		const res = await request(deps, "POST", "/auth/setup", {
			body: { username: "admin", password: PASSWORD, setup_token: "stale" },
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: "invalid_request" });
	});

	it("rejects a password equal to the username", async () => {
		const deps = testDeps();
		const res = await request(deps, "POST", "/auth/setup", {
			body: {
				username: "admintwelve1",
				password: "admintwelve1",
			},
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "password_equals_username" });
	});

	it("onboards a migrated password-less row of the same username", async () => {
		const deps = testDeps();
		await seedUser(deps, { username: "admin", role: "operator" });
		const res = await request(deps, "POST", "/auth/setup", {
			body: {
				username: "admin",
				password: PASSWORD,
			},
		});
		expect(res.status).toBe(201);
		const row = await getUser(deps.db, "admin");
		expect(row).toMatchObject({
			username: "admin",
			role: "admin",
			disabledAt: null,
		});
		expect(row?.passwordHash).not.toBeNull();
		expect(await verifyPassword(PASSWORD, row?.passwordHash ?? null)).toBe(
			true,
		);
	});

	it("lets exactly one of two concurrent setups win", async () => {
		const deps = testDeps();
		const body = {
			username: "admin",
			password: PASSWORD,
		};
		const [a, b] = await Promise.all([
			request(deps, "POST", "/auth/setup", { body }),
			request(deps, "POST", "/auth/setup", { body }),
		]);
		const statuses = [a.status, b.status].sort((x, y) => x - y);
		expect(statuses).toEqual([201, 409]);
		const loser = [a, b].find((r) => r.status === 409) as Response;
		expect(await loser.json()).toEqual({ error: "setup_closed" });
		const onboarded = await deps.db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.action, "user.onboarded"));
		expect(onboarded).toHaveLength(1);
	});

	it("also reads the body after the limiter for malformed input", async () => {
		const { limit, limiter } = recordingLimiter();
		const deps = testDeps({ env: testEnv({ LOGIN_LIMITER: limiter }) });
		const res = await request(deps, "POST", "/auth/setup", { rawBody: "{" });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: "invalid_request" });
		expect(limit).toHaveBeenCalledTimes(1);
	});

	it("rejects a cross-origin setup with 403 before touching the limiter", async () => {
		const { limit, limiter } = recordingLimiter();
		const deps = testDeps({ env: testEnv({ LOGIN_LIMITER: limiter }) });
		const res = await request(deps, "POST", "/auth/setup", {
			body: { username: "admin", password: PASSWORD },
			origin: "https://evil.example",
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "bad_origin" });
		expect(limit).not.toHaveBeenCalled();
		expect(await getUser(deps.db, "admin")).toBeUndefined();
	});

	it("returns 429 when the limiter rejects, without hashing or creating a user", async () => {
		const deps = testDeps({ env: testEnv({ LOGIN_LIMITER: denyAllLimiter }) });
		const res = await request(deps, "POST", "/auth/setup", {
			body: { username: "admin", password: PASSWORD },
		});
		expect(res.status).toBe(429);
		expect(await res.json()).toEqual({ error: "too_many_attempts" });
		expect(deriveSpy).not.toHaveBeenCalled();
		expect(await getUser(deps.db, "admin")).toBeUndefined();
	});

	it("verifies the body's Turnstile token before onboarding", async () => {
		const fetchMock = vi.fn(
			async (_url: RequestInfo | URL, _init?: RequestInit) =>
				new Response(JSON.stringify({ success: true }), { status: 200 }),
		);
		const deps = testDeps({
			env: testEnv({
				TURNSTILE_SITE_KEY: "site",
				TURNSTILE_SECRET_KEY: TURNSTILE_TEST_SECRET,
			}),
			fetch: fetchMock as unknown as typeof fetch,
		});
		const res = await request(deps, "POST", "/auth/setup", {
			body: { username: "admin", password: PASSWORD, turnstile_token: "tok-1" },
		});
		expect(res.status).toBe(201);
		const form = fetchMock.mock.calls[0]?.[1]?.body as FormData;
		expect(form.get("response")).toBe("tok-1");
	});

	it("fails Turnstile for a body that is not a JSON object, before validation or hashing", async () => {
		const fetchMock = vi.fn();
		const deps = testDeps({
			env: testEnv({
				TURNSTILE_SITE_KEY: "site",
				TURNSTILE_SECRET_KEY: TURNSTILE_TEST_SECRET,
			}),
			fetch: fetchMock as unknown as typeof fetch,
		});
		for (const rawBody of ["42", "null"]) {
			const res = await request(deps, "POST", "/auth/setup", { rawBody });
			expect(res.status).toBe(403);
			expect(await res.json()).toEqual({ error: "turnstile_failed" });
		}
		expect(fetchMock).not.toHaveBeenCalled();
		expect(deriveSpy).not.toHaveBeenCalled();
	});

	it("returns 500 when Turnstile is misconfigured", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const deps = testDeps({ env: testEnv({ TURNSTILE_SITE_KEY: "site" }) });
		const res = await request(deps, "POST", "/auth/setup", {
			body: {
				username: "admin",
				password: PASSWORD,
			},
		});
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "internal_error" });
		errorSpy.mockRestore();
	});
});

describe("POST /auth/login", () => {
	it("returns 403 password_login_disabled before parsing the body", async () => {
		const deps = testDeps();
		await seedAdmin(deps);
		await disablePasswordLogin(deps);
		const res = await request(deps, "POST", "/auth/login", {
			rawBody: "not json",
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "password_login_disabled" });
		expect(res.headers.get("set-cookie")).toBeNull();
	});

	it("still checks origin first while password login is off", async () => {
		const deps = testDeps();
		await disablePasswordLogin(deps);
		const res = await request(deps, "POST", "/auth/login", {
			origin: "https://evil.example.com",
			rawBody: "not json",
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "bad_origin" });
	});

	it("sets a Secure, HttpOnly, SameSite=Strict session cookie", async () => {
		const deps = testDeps();
		await seedAdmin(deps);
		const res = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD },
		});
		expect(res.status).toBe(204);
		const cookie = res.headers.get("set-cookie") ?? "";
		expect(cookie).toContain("hookflare_session=");
		expect(cookie).toContain("HttpOnly");
		expect(cookie).toContain("SameSite=Strict");
		expect(cookie).toContain("Path=/api/admin");
		expect(cookie).toContain("Secure");
	});

	it("rejects a login whose verified password was reset before the session insert", async () => {
		const deps = testDeps();
		await seedAdmin(deps);
		deriveSpy.mockImplementationOnce(async (...args) => {
			await deps.db
				.update(users)
				.set({ passwordHash: await hashPassword("reset-by-an-admin") })
				.where(eq(users.username, "admin"));
			return realDeriveBits(...args);
		});
		const res = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD },
		});
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "invalid_credentials" });
		expect(res.headers.get("set-cookie")).toBeNull();
		expect(await deps.db.select().from(sessions)).toEqual([]);
	});

	it("refuses a login whose session insert races with turning password login off", async () => {
		const deps = testDeps();
		await seedAdmin(deps);
		deriveSpy.mockImplementationOnce(async (...args) => {
			await disablePasswordLogin(deps);
			return realDeriveBits(...args);
		});
		const res = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD },
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "password_login_disabled" });
		expect(res.headers.get("set-cookie")).toBeNull();
		expect(await deps.db.select().from(sessions)).toEqual([]);
	});

	it("omits Secure on http://localhost", async () => {
		const deps = testDeps();
		await seedAdmin(deps);
		const res = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD },
			host: LOCALHOST,
		});
		expect(res.status).toBe(204);
		expect(res.headers.get("set-cookie") ?? "").not.toContain("Secure");
	});

	it("returns a byte-identical 401 for every failure kind, hashing once", async () => {
		const deps = testDeps();
		await seedAdmin(deps);
		await seedUser(deps, {
			username: "disabled",
			role: "operator",
			passwordHash: await hashPassword(PASSWORD),
			disabledAt: deps.now(),
		});
		await seedUser(deps, { username: "nopass", role: "operator" });
		const cases = [
			{ username: "missing", password: PASSWORD, why: "unknown user" },
			{
				username: "admin",
				password: "wrong-password-xx",
				why: "wrong password",
			},
			{ username: "disabled", password: PASSWORD, why: "disabled user" },
			{ username: "nopass", password: PASSWORD, why: "password-less user" },
		];
		const bodies: string[] = [];
		for (const c of cases) {
			deriveSpy.mockClear();
			const res = await request(deps, "POST", "/auth/login", {
				body: { username: c.username, password: c.password },
			});
			expect(res.status, c.why).toBe(401);
			bodies.push(await res.text());
			expect(deriveSpy, c.why).toHaveBeenCalledTimes(1);
		}
		expect(new Set(bodies).size).toBe(1);
	});

	it("lowercases and trims the username", async () => {
		const deps = testDeps();
		await seedAdmin(deps);
		const res = await request(deps, "POST", "/auth/login", {
			body: { username: "  Admin ", password: PASSWORD },
		});
		expect(res.status).toBe(204);
	});

	it("never trims the password", async () => {
		const deps = testDeps();
		const exact = "  pässwörd 12345 ";
		await seedAdmin(deps, exact);
		const ok = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: exact },
		});
		expect(ok.status).toBe(204);
		const trimmed = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: exact.trim() },
		});
		expect(trimmed.status).toBe(401);
	});

	it("rejects a body missing the password with 400, without hashing", async () => {
		const deps = testDeps();
		await seedAdmin(deps);
		deriveSpy.mockClear();
		const res = await request(deps, "POST", "/auth/login", {
			body: { username: "admin" },
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			error: "invalid_request",
			issues: [expect.objectContaining({ path: "password" })],
		});
		expect(deriveSpy).not.toHaveBeenCalled();
	});

	it("maps malformed and oversized bodies to 400 and still counts the limiter", async () => {
		const { limit, limiter } = recordingLimiter();
		const deps = testDeps({ env: testEnv({ LOGIN_LIMITER: limiter }) });
		const malformed = await request(deps, "POST", "/auth/login", {
			rawBody: "{",
		});
		expect(malformed.status).toBe(400);
		expect(await malformed.json()).toMatchObject({ error: "invalid_request" });
		const oversized = await request(deps, "POST", "/auth/login", {
			rawBody: JSON.stringify({
				username: "admin",
				password: "x".repeat(300 * 1024),
			}),
		});
		expect(oversized.status).toBe(400);
		expect(await oversized.json()).toMatchObject({ error: "invalid_request" });
		expect(limit).toHaveBeenCalledTimes(2);
	});

	it("rejects a non-same-origin request with 403", async () => {
		const deps = testDeps();
		const res = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD },
			origin: "https://evil.example",
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "bad_origin" });
	});

	it("denies before Turnstile and the password hash", async () => {
		const deps = testDeps({
			env: testEnv({
				LOGIN_LIMITER: denyAllLimiter,
				TURNSTILE_SITE_KEY: "site",
				TURNSTILE_SECRET_KEY: "secret",
			}),
		});
		await seedAdmin(deps);
		deriveSpy.mockClear();
		const res = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD, turnstile_token: "tok" },
		});
		expect(res.status).toBe(429);
		expect(await res.json()).toEqual({ error: "too_many_attempts" });
		expect(deriveSpy).not.toHaveBeenCalled();
		expect(deps.fetch).not.toHaveBeenCalled();
	});

	it("returns 403 before hashing when Turnstile rejects the token", async () => {
		const fetchMock = vi.fn(
			async () =>
				new Response(JSON.stringify({ success: false }), { status: 200 }),
		);
		const deps = testDeps({
			env: testEnv({
				TURNSTILE_SITE_KEY: "site",
				TURNSTILE_SECRET_KEY: "secret",
			}),
			fetch: fetchMock as unknown as typeof fetch,
		});
		await seedAdmin(deps);
		deriveSpy.mockClear();
		const res = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD, turnstile_token: "tok" },
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "turnstile_failed" });
		expect(deriveSpy).not.toHaveBeenCalled();
	});

	it("returns 503 when siteverify is unavailable", async () => {
		const fetchMock = vi.fn(async () => new Response("nope", { status: 500 }));
		const deps = testDeps({
			env: testEnv({
				TURNSTILE_SITE_KEY: "site",
				TURNSTILE_SECRET_KEY: "secret",
			}),
			fetch: fetchMock as unknown as typeof fetch,
		});
		await seedAdmin(deps);
		const res = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD, turnstile_token: "tok" },
		});
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: "turnstile_unavailable" });
	});

	it("skips the action and hostname checks for the Turnstile test secret", async () => {
		const fetchMock = vi.fn(
			async () =>
				new Response(JSON.stringify({ success: true }), { status: 200 }),
		);
		const deps = testDeps({
			env: testEnv({
				TURNSTILE_SITE_KEY: "site",
				TURNSTILE_SECRET_KEY: TURNSTILE_TEST_SECRET,
			}),
			fetch: fetchMock as unknown as typeof fetch,
		});
		await seedAdmin(deps);
		const res = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD, turnstile_token: "tok" },
		});
		expect(res.status).toBe(204);
		expect(fetchMock).toHaveBeenCalled();
	});

	it("returns 500 and logs when only one Turnstile key is set", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const deps = testDeps({ env: testEnv({ TURNSTILE_SITE_KEY: "site" }) });
		const res = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD, turnstile_token: "tok" },
		});
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "internal_error" });
		const lines = errorSpy.mock.calls.map((call) => String(call[0]));
		expect(lines.some((l) => l.includes("admin.turnstile_misconfigured"))).toBe(
			true,
		);
		errorSpy.mockRestore();
	});
});

describe("POST /auth/logout", () => {
	it("deletes the session and the next /me returns 401", async () => {
		const deps = testDeps();
		await seedAdmin(deps);
		const login = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD },
		});
		expect(login.status).toBe(204);
		const cookie = cookieOf(login);

		const me = await request(deps, "GET", "/me", { headers: { cookie } });
		expect(me.status).toBe(200);

		const logout = await request(deps, "POST", "/auth/logout", {
			headers: { cookie },
		});
		expect(logout.status).toBe(204);

		const after = await request(deps, "GET", "/me", { headers: { cookie } });
		expect(after.status).toBe(401);
	});

	it("ends the previous session when signing in again with its cookie", async () => {
		const deps = testDeps();
		await seedAdmin(deps);
		const first = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD },
		});
		const old = cookieOf(first);
		const second = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD },
			headers: { cookie: old },
		});
		expect(second.status).toBe(204);
		const fresh = cookieOf(second);
		expect(fresh).not.toBe(old);
		expect(
			(await request(deps, "GET", "/me", { headers: { cookie: old } })).status,
		).toBe(401);
		expect(
			(await request(deps, "GET", "/me", { headers: { cookie: fresh } }))
				.status,
		).toBe(200);
	});

	it("requires a same-origin request", async () => {
		const deps = testDeps();
		const res = await request(deps, "POST", "/auth/logout", {
			origin: "https://evil.example",
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "bad_origin" });
	});
	it("clears the cookie and deletes nothing when no session cookie is sent", async () => {
		const deps = testDeps();
		await seedAdmin(deps);
		const login = await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: PASSWORD },
		});
		const cookie = cookieOf(login);
		const logout = await request(deps, "POST", "/auth/logout");
		expect(logout.status).toBe(204);
		expect(logout.headers.get("set-cookie")).toMatch(/Max-Age=0/i);
		const me = await request(deps, "GET", "/me", { headers: { cookie } });
		expect(me.status).toBe(200);
	});
});

describe("login rate limiting key", () => {
	it("keys by ip and never includes the username", async () => {
		const { keys, limiter } = recordingLimiter();
		const deps = testDeps({ env: testEnv({ LOGIN_LIMITER: limiter }) });
		await request(deps, "POST", "/auth/login", {
			body: { username: "top-secret-user", password: "wrong-password-xx" },
			headers: { "cf-connecting-ip": "203.0.113.7" },
		});
		expect(keys).toEqual(["ip:203.0.113.7"]);
		expect(keys.join(" ")).not.toContain("top-secret-user");
	});

	it("falls back to ip:unknown without the header", async () => {
		const { keys, limiter } = recordingLimiter();
		const deps = testDeps({ env: testEnv({ LOGIN_LIMITER: limiter }) });
		await request(deps, "POST", "/auth/login", {
			body: { username: "admin", password: "wrong-password-xx" },
		});
		expect(keys).toEqual(["ip:unknown"]);
	});
});
