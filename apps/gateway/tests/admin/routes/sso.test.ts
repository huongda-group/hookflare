import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetOidcCacheForTests } from "../../../src/admin/auth/oidc";
import { hashPassword } from "../../../src/admin/auth/password";
import { createApp } from "../../../src/app";
import { auditLogs, sessions, users } from "../../../src/core/db/schema";
import type { Deps } from "../../../src/deps";
import { auditRows, beforeNextBatch } from "../../helpers/admin";
import { testDeps } from "../../helpers/deps";
import { testEnv } from "../../helpers/env";
import { createFakeIdp } from "../../helpers/fake-idp";
import { faultyDeps } from "../../helpers/faults";

const ORIGIN = "https://hooks.example.com";
const CLIENT_ID = "hookflare-e2e";
const CLIENT_SECRET = "e2e-secret";
const NOW = 1_800_000_000_000;
const PASSWORD = "correct-horse-battery";

type Fixture = Awaited<ReturnType<typeof setupOidc>>;

function oidcVars(
	fake: { issuer: string },
	overrides: Record<string, string> = {},
): Record<string, string> {
	return {
		OIDC_ISSUER: fake.issuer,
		OIDC_CLIENT_ID: CLIENT_ID,
		OIDC_CLIENT_SECRET: CLIENT_SECRET,
		OIDC_DISPLAY_NAME: "Fake IdP",
		...overrides,
	};
}

async function setupOidc(adminEmails = "") {
	resetOidcCacheForTests();
	const fake = await createFakeIdp();
	const deps = testDeps({
		fetch: fake.fetch,
		env: testEnv(oidcVars(fake, { OIDC_ADMIN_EMAILS: adminEmails })),
		now: () => NOW,
	});
	const app = createApp({ createDeps: () => deps });
	return { fake, deps, app };
}

function request(
	deps: Deps,
	app: ReturnType<typeof createApp>,
	method: string,
	path: string,
	opts: { headers?: Record<string, string> } = {},
) {
	return app.request(
		`${ORIGIN}${path}`,
		{ method, headers: opts.headers },
		deps.env,
	);
}

async function startFlow(t: Fixture, next?: string, ip = "203.0.113.7") {
	const path = `/api/admin/v1/auth/sso/start${next === undefined ? "" : `?next=${encodeURIComponent(next)}`}`;
	const res = await request(t.deps, t.app, "GET", path, {
		headers: ip === "" ? {} : { "cf-connecting-ip": ip },
	});
	const setCookie = res.headers.get("set-cookie") ?? "";
	return {
		res,
		location: res.headers.get("location"),
		flowCookie: (setCookie.split(";")[0] ?? "").trim(),
	};
}

function stateOf(location: string | null): string | null {
	if (!location) return null;
	return new URL(location).searchParams.get("state");
}

function nonceOf(location: string | null): string {
	if (!location) return "";
	return new URL(location).searchParams.get("nonce") ?? "";
}

async function signFor(t: Fixture, claims: Record<string, unknown>) {
	const idToken = await t.fake.signIdToken(claims);
	t.fake.setTokenResponse(
		new Response(JSON.stringify({ id_token: idToken }), {
			status: 200,
			headers: { "content-type": "application/json" },
		}),
	);
	return idToken;
}

function validClaims(
	issuer: string,
	nonce: string,
	email: string,
	sub = "sub-1",
): Record<string, unknown> {
	return {
		iss: issuer,
		aud: CLIENT_ID,
		sub,
		exp: Math.floor(NOW / 1000) + 3600,
		iat: Math.floor(NOW / 1000),
		nonce,
		email,
		email_verified: true,
	};
}

function callbackRequest(
	t: Fixture,
	query: string,
	cookie: string,
	deps: Deps = t.deps,
	app: ReturnType<typeof createApp> = t.app,
) {
	return request(deps, app, "GET", `/api/admin/v1/auth/sso/callback${query}`, {
		headers: cookie ? { cookie } : {},
	});
}

async function sessionCount(deps: Deps): Promise<number> {
	return (await deps.db.select().from(sessions)).length;
}

function sessionCookieOf(res: Response): string {
	const all = res.headers.getSetCookie?.() ?? [
		res.headers.get("set-cookie") ?? "",
	];
	const found = all.find((h) => h.startsWith("hookflare_session="));
	return (found?.split(";")[0] ?? "").trim();
}

function flowClearOf(res: Response): string | undefined {
	const all = res.headers.getSetCookie?.() ?? [
		res.headers.get("set-cookie") ?? "",
	];
	return all.find((h) => h.startsWith("hookflare_sso="));
}

describe("GET /auth/sso/start", () => {
	it("answers 404 when SSO is off", async () => {
		const fake = await createFakeIdp();
		const deps = testDeps({ fetch: fake.fetch });
		const app = createApp({ createDeps: () => deps });
		const res = await request(deps, app, "GET", "/api/admin/v1/auth/sso/start");
		expect(res.status).toBe(404);
		expect(res.headers.get("set-cookie")).toBeNull();
	});

	it("fails closed with 500 when misconfigured, without side effects", async () => {
		const fake = await createFakeIdp();
		const seen: string[] = [];
		const limiter = {
			limit: async ({ key }: { key: string }) => {
				seen.push(key);
				return { success: true };
			},
		} as unknown as RateLimit;
		const deps = testDeps({
			fetch: fake.fetch,
			env: testEnv({
				...oidcVars(fake),
				OIDC_CLIENT_SECRET: "",
				LOGIN_LIMITER: limiter,
			}),
		});
		const app = createApp({ createDeps: () => deps });
		const res = await request(deps, app, "GET", "/api/admin/v1/auth/sso/start");
		expect(res.status).toBe(500);
		expect(res.headers.get("set-cookie")).toBeNull();
		expect(seen).toEqual([]);
	});

	it("redirects to the provider with PKCE and the exact redirect URI", async () => {
		const t = await setupOidc();
		const { res, location, flowCookie } = await startFlow(t, "/events?x=1");
		expect(res.status).toBe(302);
		expect(flowCookie.startsWith("hookflare_sso=")).toBe(true);
		const url = new URL(location ?? "");
		expect(`${url.origin}${url.pathname}`).toBe(`${t.fake.issuer}/authorize`);
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
		expect(url.searchParams.get("redirect_uri")).toBe(
			`${ORIGIN}/api/admin/v1/auth/sso/callback`,
		);
		expect(url.searchParams.get("scope")).toBe("openid email");
		expect(url.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(url.searchParams.get("nonce")).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
	});

	it("redirects with sso_unavailable when discovery fails", async () => {
		const t = await setupOidc();
		const broken: typeof fetch = (async (input: unknown, init?: unknown) => {
			const url = String(
				input instanceof Request ? (input as Request).url : input,
			);
			if (url.includes(".well-known"))
				return new Response("boom", { status: 500 });
			return t.fake.fetch(input as string, init as RequestInit);
		}) as typeof fetch;
		const deps = testDeps({
			fetch: broken,
			env: testEnv(oidcVars(t.fake)),
			now: () => NOW,
		});
		const app = createApp({ createDeps: () => deps });
		const res = await request(
			deps,
			app,
			"GET",
			"/api/admin/v1/auth/sso/start",
			{
				headers: { "cf-connecting-ip": "203.0.113.7" },
			},
		);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_unavailable",
		);
		expect(sessionCookieOf(res)).toBe("");
		expect(await sessionCount(deps)).toBe(0);
	});

	it("redirects with sso_failed when the login limiter rejects", async () => {
		const t = await setupOidc();
		const deps = testDeps({
			fetch: t.fake.fetch,
			env: testEnv({
				...oidcVars(t.fake),
				LOGIN_LIMITER: {
					limit: async () => ({ success: false }),
				} as unknown as RateLimit,
			}),
			now: () => NOW,
		});
		const app = createApp({ createDeps: () => deps });
		const res = await request(
			deps,
			app,
			"GET",
			"/api/admin/v1/auth/sso/start",
			{
				headers: { "cf-connecting-ip": "203.0.113.9" },
			},
		);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("/login?sso_error=sso_failed");
	});

	it("falls back to ip:unknown without the header", async () => {
		const t = await setupOidc();
		const { res, location } = await startFlow(t, undefined, "");
		expect(res.status).toBe(302);
		expect(location).toContain("/authorize");
	});

	it("answers 404 and 500 on callback when SSO is off or misconfigured", async () => {
		const fake = await createFakeIdp();
		const offDeps = testDeps({ fetch: fake.fetch });
		const offApp = createApp({ createDeps: () => offDeps });
		const off = await request(
			offDeps,
			offApp,
			"GET",
			"/api/admin/v1/auth/sso/callback?code=c&state=s",
		);
		expect(off.status).toBe(404);
		const badDeps = testDeps({
			fetch: fake.fetch,
			env: testEnv({ OIDC_ISSUER: "https://idp.example.com" }),
		});
		const badApp = createApp({ createDeps: () => badDeps });
		const bad = await request(
			badDeps,
			badApp,
			"GET",
			"/api/admin/v1/auth/sso/callback?code=c&state=s",
		);
		expect(bad.status).toBe(500);
	});
});

describe("GET /auth/sso/callback success", () => {
	it("binds a provisioned user, sets a session, and logs in", async () => {
		const t = await setupOidc();
		const target = `provisioned-${crypto.randomUUID().slice(0, 8)}@x.io`;
		await t.deps.db.insert(users).values({
			username: "provisioned-user",
			role: "viewer",
			ssoEmail: target,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const before = await sessionCount(t.deps);
		const started = await startFlow(t, "/events?x=1");
		const state = stateOf(started.location);
		expect(state).not.toBeNull();
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), target),
		);
		const res = await callbackRequest(
			t,
			`?code=code-1&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("/events?x=1");
		const cookie = sessionCookieOf(res);
		expect(cookie.startsWith("hookflare_session=")).toBe(true);
		expect(await sessionCount(t.deps)).toBe(before + 1);
		expect(flowClearOf(res)).toMatch(/Max-Age=0/i);
		const me = await request(t.deps, t.app, "GET", "/api/admin/v1/me", {
			headers: { cookie },
		});
		expect(me.status).toBe(200);
		const [row] = await t.deps.db
			.select()
			.from(users)
			.where(eq(users.username, "provisioned-user"));
		expect(row.ssoSubject).toBe("sub-1");
		expect(row.ssoIssuer).toBe(t.fake.issuer);
	});

	it("signs in by binding after the IdP email changes", async () => {
		const t = await setupOidc();
		await t.deps.db.insert(users).values({
			username: "roaming-user",
			role: "viewer",
			ssoEmail: "old@x.io",
			ssoIssuer: t.fake.issuer,
			ssoSubject: "sub-roam",
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(
				t.fake.issuer,
				nonceOf(started.location),
				"new@x.io",
				"sub-roam",
			),
		);
		const res = await callbackRequest(
			t,
			`?code=code-2&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("/");
		expect(sessionCookieOf(res).startsWith("hookflare_session=")).toBe(true);
	});

	it("bootstraps the first admin via OIDC_ADMIN_EMAILS", async () => {
		const t = await setupOidc("owner@example.com");
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(
				t.fake.issuer,
				nonceOf(started.location),
				"Owner@Example.com",
			),
		);
		const res = await callbackRequest(
			t,
			`?code=code-9&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
		const [row] = await t.deps.db
			.select()
			.from(users)
			.where(eq(users.username, "owner@example.com"));
		expect(row).toMatchObject({
			role: "admin",
			passwordHash: null,
			ssoEmail: "owner@example.com",
			ssoIssuer: t.fake.issuer,
			ssoSubject: "sub-1",
		});
		const audits = await auditRows(t.deps, "owner@example.com");
		expect(audits.filter((a) => a.action === "user.onboarded")).toHaveLength(1);
		expect(audits[0].diffJson).toMatchObject({ role: "admin", via: "sso" });
		const cookie = sessionCookieOf(res);
		const me = await request(t.deps, t.app, "GET", "/api/admin/v1/me", {
			headers: { cookie },
		});
		expect(me.status).toBe(200);
	});

	it("creates a single admin from two concurrent JIT callbacks", async () => {
		const t = await setupOidc("owner@example.com");
		const started = await startFlow(t, "/events");
		const state = stateOf(started.location) ?? "";
		const idToken = await t.fake.signIdToken(
			validClaims(
				t.fake.issuer,
				nonceOf(started.location),
				"owner@example.com",
			),
		);
		t.fake.setTokenResponse(
			new Response(JSON.stringify({ id_token: idToken }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const [resA, resB] = await Promise.all([
			callbackRequest(t, `?code=code-a&state=${state}`, started.flowCookie),
			callbackRequest(t, `?code=code-b&state=${state}`, started.flowCookie),
		]);
		for (const res of [resA, resB]) {
			expect(res.status).toBe(302);
			expect(res.headers.get("location")).toBe("/events");
			expect(sessionCookieOf(res).startsWith("hookflare_session=")).toBe(true);
		}
		const owners = await t.deps.db
			.select()
			.from(users)
			.where(eq(users.username, "owner@example.com"));
		expect(owners).toHaveLength(1);
		const audits = (await auditRows(t.deps, "owner@example.com")).filter(
			(a) => a.action === "user.onboarded",
		);
		expect(audits).toHaveLength(1);
		const cookieA = sessionCookieOf(resA);
		const cookieB = sessionCookieOf(resB);
		expect(cookieA).not.toBe(cookieB);
		for (const cookie of [cookieA, cookieB]) {
			const me = await request(t.deps, t.app, "GET", "/api/admin/v1/me", {
				headers: { cookie },
			});
			expect(me.status).toBe(200);
		}
	});

	it("binds exactly one of two concurrent different-subject callbacks", async () => {
		for (let round = 0; round < 2; round++) {
			const t = await setupOidc();
			const email = `shared-${round}-${crypto.randomUUID().slice(0, 6)}@x.io`;
			await t.deps.db.insert(users).values({
				username: `shared-${round}`,
				role: "viewer",
				ssoEmail: email,
				createdAt: NOW,
				updatedAt: NOW,
			});
			const started = await startFlow(t);
			const state = stateOf(started.location) ?? "";
			const nonce = nonceOf(started.location);
			const tokenA = await t.fake.signIdToken({
				...validClaims(t.fake.issuer, nonce, email),
				sub: `sub-A-${round}`,
			});
			const tokenB = await t.fake.signIdToken({
				...validClaims(t.fake.issuer, nonce, email),
				sub: `sub-B-${round}`,
			});
			let calls = 0;
			t.fake.setTokenResponse(
				() =>
					new Response(
						JSON.stringify({ id_token: ++calls === 1 ? tokenA : tokenB }),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
			);
			const [resA, resB] = await Promise.all([
				callbackRequest(t, `?code=code-a&state=${state}`, started.flowCookie),
				callbackRequest(t, `?code=code-b&state=${state}`, started.flowCookie),
			]);
			const locations = [resA, resB]
				.map((r) => r.headers.get("location"))
				.sort();
			expect(locations).toEqual([
				"/",
				"/login?sso_error=sso_identity_conflict",
			]);
			const [row] = await t.deps.db
				.select()
				.from(users)
				.where(eq(users.username, `shared-${round}`));
			expect([`sub-A-${round}`, `sub-B-${round}`]).toContain(row.ssoSubject);
		}
	});

	it("signs in when another callback bound the same subject first", async () => {
		const t = await setupOidc();
		const username = `race-win-${crypto.randomUUID().slice(0, 6)}`;
		const email = "race-win@x.io";
		await t.deps.db.insert(users).values({
			username,
			role: "viewer",
			ssoEmail: email,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email, "sub-race"),
		);
		beforeNextBatch(t.deps, () =>
			t.deps.db
				.update(users)
				.set({ ssoIssuer: t.fake.issuer, ssoSubject: "sub-race" })
				.where(eq(users.username, username)),
		);
		const res = await callbackRequest(
			t,
			`?code=code-r&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("/");
		expect(sessionCookieOf(res).startsWith("hookflare_session=")).toBe(true);
	});

	it("treats a concurrently bound different identity as a conflict", async () => {
		const t = await setupOidc();
		const username = `race-lose-${crypto.randomUUID().slice(0, 6)}`;
		const email = "race-lose@x.io";
		await t.deps.db.insert(users).values({
			username,
			role: "viewer",
			ssoEmail: email,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email, "sub-mine"),
		);
		beforeNextBatch(t.deps, async () => {
			await t.deps.db.delete(users).where(eq(users.username, username));
			await t.deps.db.insert(users).values({
				username: `race-other-${crypto.randomUUID().slice(0, 6)}`,
				role: "viewer",
				ssoEmail: email,
				ssoIssuer: t.fake.issuer,
				ssoSubject: "sub-theirs",
				createdAt: NOW,
				updatedAt: NOW,
			});
		});
		const res = await callbackRequest(
			t,
			`?code=code-r&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_identity_conflict",
		);
		expect(sessionCookieOf(res)).toBe("");
	});

	it("fails the callback when the binding changed before the session insert", async () => {
		const t = await setupOidc();
		const username = `stale-${crypto.randomUUID().slice(0, 6)}`;
		await t.deps.db.insert(users).values({
			username,
			role: "viewer",
			ssoEmail: "stale@x.io",
			ssoIssuer: t.fake.issuer,
			ssoSubject: "sub-stale",
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(
				t.fake.issuer,
				nonceOf(started.location),
				"stale@x.io",
				"sub-stale",
			),
		);
		const before = await sessionCount(t.deps);
		beforeNextBatch(t.deps, () =>
			t.deps.db
				.update(users)
				.set({ disabledAt: NOW })
				.where(eq(users.username, username)),
		);
		const res = await callbackRequest(
			t,
			`?code=code-s&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe("/login?sso_error=sso_failed");
		expect(sessionCookieOf(res)).toBe("");
		expect(await sessionCount(t.deps)).toBe(before);
	});

	it("returns 500 when the JIT batch fails for another reason", async () => {
		const t = await setupOidc("infra@example.com");
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(
				t.fake.issuer,
				nonceOf(started.location),
				"infra@example.com",
			),
		);
		const broken = faultyDeps(t.deps, {
			d1: [{ match: /insert into "users"/i }],
		});
		const app = createApp({ createDeps: () => broken });
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const res = await request(
				broken,
				app,
				"GET",
				`/api/admin/v1/auth/sso/callback?code=c&state=${state}`,
				{ headers: { cookie: started.flowCookie } },
			);
			expect(res.status).toBe(500);
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("refuses the callback when the sso_email changed mid-flight", async () => {
		const t = await setupOidc();
		const username = `moving-${crypto.randomUUID().slice(0, 6)}`;
		await t.deps.db.insert(users).values({
			username,
			role: "viewer",
			ssoEmail: "moving@x.io",
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(
				t.fake.issuer,
				nonceOf(started.location),
				"moving@x.io",
				"sub-move",
			),
		);
		const before = await sessionCount(t.deps);
		beforeNextBatch(t.deps, () =>
			t.deps.db
				.update(users)
				.set({ ssoEmail: "elsewhere@x.io" })
				.where(eq(users.username, username)),
		);
		const res = await callbackRequest(
			t,
			`?code=code-m&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
		expect([
			"/login?sso_error=sso_failed",
			"/login?sso_error=sso_not_provisioned",
		]).toContain(res.headers.get("location"));
		expect(sessionCookieOf(res)).toBe("");
		expect(await sessionCount(t.deps)).toBe(before);
	});

	it("returns not_provisioned when a JIT insert hits a taken sso_email", async () => {
		const t = await setupOidc("fresh@example.com");
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(
				t.fake.issuer,
				nonceOf(started.location),
				"fresh@example.com",
				"sub-f",
			),
		);
		beforeNextBatch(t.deps, () =>
			t.deps.db.insert(users).values({
				username: `blocker-${crypto.randomUUID().slice(0, 6)}`,
				role: "viewer",
				ssoEmail: "fresh@example.com",
				createdAt: NOW,
				updatedAt: NOW,
			}),
		);
		const res = await callbackRequest(
			t,
			`?code=code-j&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_not_provisioned",
		);
	});
});

describe("GET /auth/sso/callback failures", () => {
	it("rejects an identity bound to another subject", async () => {
		const t = await setupOidc();
		await t.deps.db.insert(users).values({
			username: "victim-one",
			role: "viewer",
			ssoEmail: "victim@x.io",
			ssoIssuer: t.fake.issuer,
			ssoSubject: "sub-victim",
			createdAt: NOW,
			updatedAt: NOW,
		});
		const before = await sessionCount(t.deps);
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(
				t.fake.issuer,
				nonceOf(started.location),
				"victim@x.io",
				"sub-attacker",
			),
		);
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_identity_conflict",
		);
		expect(sessionCookieOf(res)).toBe("");
		expect(await sessionCount(t.deps)).toBe(before);
		expect(flowClearOf(res)).toMatch(/Max-Age=0/i);
	});

	it("rejects an identity bound under another issuer", async () => {
		const t = await setupOidc();
		await t.deps.db.insert(users).values({
			username: "victim-two",
			role: "viewer",
			ssoEmail: "victim@x.io",
			ssoIssuer: "https://other.example.com",
			ssoSubject: "sub-1",
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), "victim@x.io"),
		);
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_identity_conflict",
		);
		expect(sessionCookieOf(res)).toBe("");
	});

	it("rejects unknown emails as not_provisioned", async () => {
		const t = await setupOidc();
		const before = await sessionCount(t.deps);
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), "stranger@x.io"),
		);
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_not_provisioned",
		);
		expect(sessionCookieOf(res)).toBe("");
		expect(await sessionCount(t.deps)).toBe(before);
		expect(flowClearOf(res)).toMatch(/Max-Age=0/i);
	});

	it.each([true, false])(
		"rejects a disabled user (bound=%s) as disabled",
		async (bound) => {
			const t = await setupOidc();
			await t.deps.db.insert(users).values({
				username: `shut-${bound}`,
				role: "viewer",
				ssoEmail: "shut@x.io",
				ssoIssuer: bound ? t.fake.issuer : null,
				ssoSubject: bound ? "sub-shut" : null,
				disabledAt: NOW,
				createdAt: NOW,
				updatedAt: NOW,
			});
			const started = await startFlow(t);
			const state = stateOf(started.location);
			await signFor(
				t,
				validClaims(
					t.fake.issuer,
					nonceOf(started.location),
					"shut@x.io",
					bound ? "sub-shut" : "sub-new",
				),
			);
			const denied = await callbackRequest(
				t,
				`?code=c&state=${state}`,
				started.flowCookie,
			);
			expect(denied.headers.get("location")).toBe(
				"/login?sso_error=sso_disabled_user",
			);
			expect(sessionCookieOf(denied)).toBe("");
		},
	);

	it("rejects a listed admin email that cannot be a username", async () => {
		const email = `toolong-${"a".repeat(70)}@x.io`;
		const t = await setupOidc(email);
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email),
		);
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_not_provisioned",
		);
		expect(await t.deps.db.select().from(users)).toEqual([]);
	});

	it("rejects a listed admin email whose username is taken", async () => {
		const email = `taken-${crypto.randomUUID().slice(0, 6)}@x.io`;
		const t = await setupOidc(email);
		await t.deps.db.insert(users).values({
			username: email,
			role: "viewer",
			passwordHash: "hash",
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email),
		);
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_not_provisioned",
		);
		const [row] = await t.deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(row.role).toBe("viewer");
		expect(row.ssoSubject).toBeNull();
	});

	it("rejects a missing or tampered flow cookie", async () => {
		const t = await setupOidc();
		const none = await callbackRequest(t, "?code=c&state=s", "");
		expect(none.headers.get("location")).toBe("/login?sso_error=sso_failed");
		const started = await startFlow(t);
		const raw = started.flowCookie;
		const at = raw.indexOf("=") + 11;
		const tampered = `${raw.slice(0, at)}${raw[at] === "A" ? "g" : "A"}${raw.slice(at + 1)}`;
		const bad = await callbackRequest(t, "?code=c&state=s", tampered);
		expect(bad.headers.get("location")).toBe("/login?sso_error=sso_failed");
		expect(sessionCookieOf(bad)).toBe("");
		expect(flowClearOf(bad)).toMatch(/Max-Age=0/i);
	});

	it("rejects a state mismatch and a provider error", async () => {
		const t = await setupOidc();
		const started = await startFlow(t);
		const mismatch = await callbackRequest(
			t,
			"?code=c&state=wrong-state",
			started.flowCookie,
		);
		expect(mismatch.headers.get("location")).toBe(
			"/login?sso_error=sso_failed",
		);
		const denied = await callbackRequest(
			t,
			"?error=access_denied&state=x",
			started.flowCookie,
		);
		expect(denied.headers.get("location")).toBe("/login?sso_error=sso_failed");
	});

	it("redirects with sso_unavailable when the token endpoint is down", async () => {
		const t = await setupOidc();
		await t.deps.db.insert(users).values({
			username: "down-user",
			role: "viewer",
			ssoEmail: "down@x.io",
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		t.fake.setTokenResponse(new Response("boom", { status: 500 }));
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_unavailable",
		);
		expect(sessionCookieOf(res)).toBe("");
	});

	it("redirects with sso_unavailable when discovery fails at callback time", async () => {
		const t = await setupOidc();
		await t.deps.db.insert(users).values({
			username: "late-user",
			role: "viewer",
			ssoEmail: "late@x.io",
			createdAt: NOW,
			updatedAt: NOW,
		});
		let breakDiscovery = false;
		const wrapped: typeof fetch = (async (input: unknown, init?: unknown) => {
			const url = String(
				input instanceof Request ? (input as Request).url : input,
			);
			if (breakDiscovery && url.includes(".well-known")) {
				return new Response("boom", { status: 500 });
			}
			return t.fake.fetch(input as string, init as RequestInit);
		}) as typeof fetch;
		const deps = testDeps({
			fetch: wrapped,
			env: testEnv(oidcVars(t.fake)),
			now: () => NOW,
		});
		const app = createApp({ createDeps: () => deps });
		const scoped = { fake: t.fake, deps, app };
		const started = await startFlow(scoped);
		const state = stateOf(started.location);
		await signFor(
			scoped,
			validClaims(t.fake.issuer, nonceOf(started.location), "late@x.io"),
		);
		breakDiscovery = true;
		resetOidcCacheForTests();
		const res = await callbackRequest(
			scoped,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_unavailable",
		);
		expect(sessionCookieOf(res)).toBe("");
	});

	it("redirects with sso_failed when the token is invalid", async () => {
		const t = await setupOidc();
		await t.deps.db.insert(users).values({
			username: "bad-token-user",
			role: "viewer",
			ssoEmail: "bad@x.io",
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(t, validClaims(t.fake.issuer, "wrong-nonce", "bad@x.io"));
		const before = await sessionCount(t.deps);
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe("/login?sso_error=sso_failed");
		expect(sessionCookieOf(res)).toBe("");
		expect(await sessionCount(t.deps)).toBe(before);
	});

	it("keeps only a safe same-origin next on success", async () => {
		for (const next of [
			"//evil.com",
			"https://evil.com",
			"/\\evil.com",
			"/login",
		]) {
			const email = `safe-${crypto.randomUUID().slice(0, 6)}@x.io`;
			const t = await setupOidc(email);
			const started = await startFlow(t, next);
			const state = stateOf(started.location);
			await signFor(
				t,
				validClaims(t.fake.issuer, nonceOf(started.location), email),
			);
			const res = await callbackRequest(
				t,
				`?code=c&state=${state}`,
				started.flowCookie,
			);
			expect(res.status, next).toBe(302);
			expect(res.headers.get("location"), next).toBe("/");
		}
	});

	it("leaves password login working while the provider is down", async () => {
		const t = await setupOidc();
		await t.deps.db.insert(users).values({
			username: "local-admin",
			role: "admin",
			passwordHash: await hashPassword(PASSWORD),
			passwordChangedAt: NOW,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const broken: typeof fetch = (async () => {
			throw new TypeError("provider down");
		}) as typeof fetch;
		const deps = testDeps({
			fetch: broken,
			env: testEnv(oidcVars(t.fake)),
			now: () => NOW,
		});
		const app = createApp({ createDeps: () => deps });
		const res = await app.request(
			`${ORIGIN}/api/admin/v1/auth/login`,
			{
				method: "POST",
				headers: { origin: ORIGIN, "content-type": "application/json" },
				body: JSON.stringify({ username: "local-admin", password: PASSWORD }),
			},
			deps.env,
		);
		expect(res.status).toBe(204);
	});

	it("never logs secrets across success and failure", async () => {
		const lines: string[] = [];
		const spies = (["log", "warn", "error"] as const).map((level) =>
			vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
				lines.push(args.map(String).join(" "));
			}),
		);
		try {
			const t = await setupOidc("logged@example.com");
			const code = `code-${crypto.randomUUID()}`;
			const started = await startFlow(t);
			const state = stateOf(started.location) ?? "";
			const nonce = nonceOf(started.location);
			const idToken = await signFor(
				t,
				validClaims(t.fake.issuer, nonce, "logged@example.com"),
			);
			const ok = await callbackRequest(
				t,
				`?code=${code}&state=${state}`,
				started.flowCookie,
			);
			expect(ok.status).toBe(302);
			expect(ok.headers.get("location")).toBe("/");
			const bad = await callbackRequest(
				t,
				`?code=${code}&state=wrong-${state}`,
				started.flowCookie,
			);
			expect(bad.status).toBe(302);
			for (const secret of [code, idToken, state, nonce, CLIENT_SECRET]) {
				expect(
					lines.some((line) => line.includes(secret)),
					`log contains ${secret.slice(0, 12)}…`,
				).toBe(false);
			}
			expect(lines.some((l) => l.includes("admin.sso_login_ok"))).toBe(true);
			expect(lines.some((l) => l.includes("admin.sso_login_failed"))).toBe(
				true,
			);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});
});

beforeEach(async () => {
	resetOidcCacheForTests();
	const { db } = testDeps();
	await db.delete(auditLogs);
	await db.delete(sessions);
	await db.delete(users);
});
