import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { resetOidcCacheForTests } from "../../../src/admin/auth/oidc";
import { hashPassword } from "../../../src/admin/auth/password";
import { createApp } from "../../../src/app";
import {
	auditLogs,
	sessions,
	ssoAllowedEmails,
	ssoProviders,
	users,
} from "../../../src/core/db/schema";
import { newId } from "../../../src/core/ids";
import { sealClientSecret } from "../../../src/core/sso-providers";
import type { Deps } from "../../../src/deps";
import { beforeNextBatch } from "../../helpers/admin";
import { testDeps } from "../../helpers/deps";
import { testEnv } from "../../helpers/env";
import { createFakeIdp } from "../../helpers/fake-idp";

const ORIGIN = "https://hooks.example.com";
const CLIENT_ID = "hookflare-e2e";
const CLIENT_SECRET = "e2e-secret";
const NOW = 1_800_000_000_000;
const PASSWORD = "correct-horse-battery";

type Fixture = {
	fake: Awaited<ReturnType<typeof createFakeIdp>>;
	deps: Deps;
	app: ReturnType<typeof createApp>;
	providerId: string;
};

async function setupProvider(
	opts: { allow: string[]; enabled?: boolean } = { allow: [] },
) {
	resetOidcCacheForTests();
	const fake = await createFakeIdp();
	const deps = testDeps({
		fetch: fake.fetch,
		env: testEnv(),
		now: () => NOW,
	});
	const providerId = newId("ssp", NOW);
	const sealed = await sealClientSecret(deps.env, providerId, CLIENT_SECRET);
	await deps.db.insert(ssoProviders).values({
		id: providerId,
		name: "Fake IdP",
		issuer: fake.issuer,
		clientId: CLIENT_ID,
		clientSecretEnc: sealed.clientSecretEnc,
		clientSecretFingerprint: sealed.clientSecretFingerprint,
		enabled: opts.enabled ?? true,
		createdAt: NOW,
		updatedAt: NOW,
	});
	for (const email of opts.allow) {
		await deps.db.insert(ssoAllowedEmails).values({
			providerId,
			email,
			createdAt: NOW,
		});
	}
	const app = createApp({ createDeps: () => deps });
	return { fake, deps, app, providerId };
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
	const path = `/api/admin/v1/auth/sso/${t.providerId}/start${next === undefined ? "" : `?next=${encodeURIComponent(next)}`}`;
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

function callbackRequest(t: Fixture, query: string, cookie: string) {
	return request(
		t.deps,
		t.app,
		"GET",
		`/api/admin/v1/auth/sso/callback${query}`,
		{
			headers: cookie ? { cookie } : {},
		},
	);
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

beforeEach(async () => {
	const { db } = testDeps();
	await db.delete(sessions);
	await db.delete(auditLogs);
	await db.delete(users);
	await db.delete(ssoAllowedEmails);
	await db.delete(ssoProviders);
});

describe("sso start per provider", () => {
	it("answers 404 for an unknown provider", async () => {
		const t = await setupProvider({ allow: [] });
		const res = await request(
			t.deps,
			t.app,
			"GET",
			"/api/admin/v1/auth/sso/ssp_00000000000000000000000000/start",
		);
		expect(res.status).toBe(404);
	});

	it("answers 404 for a disabled provider", async () => {
		const t = await setupProvider({ allow: ["a@x.io"], enabled: false });
		const res = await request(
			t.deps,
			t.app,
			"GET",
			`/api/admin/v1/auth/sso/${t.providerId}/start`,
		);
		expect(res.status).toBe(404);
	});
});

describe("sso callback", () => {
	it("provisions a viewer for an allowlisted new email", async () => {
		const email = `new-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t, "/events?x=1");
		expect(started.res.status).toBe(302);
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
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("/events?x=1");
		const [user] = await t.deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(user?.role).toBe("viewer");
		const audits = await t.deps.db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.resourceId, email));
		expect(audits).toHaveLength(1);
		expect(audits[0].diffJson).toMatchObject({
			via: "sso",
			provider_id: t.providerId,
		});
	});

	it("refuses an email not on the allowlist", async () => {
		const t = await setupProvider({ allow: ["allowed@x.io"] });
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(
				t.fake.issuer,
				nonceOf(started.location),
				"stranger@example.com",
			),
		);
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_not_allowed",
		);
	});

	it("signs in an already bound user", async () => {
		const email = `bound-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		await t.deps.db.insert(users).values({
			username: email,
			role: "viewer",
			passwordHash: null,
			ssoProviderId: t.providerId,
			ssoSubject: "sub-1",
			ssoEmail: email,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email, "sub-1"),
		);
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
		expect(sessionCookieOf(res)).not.toBe("");
	});

	it("refuses a disabled bound user", async () => {
		const email = `dis-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		await t.deps.db.insert(users).values({
			username: email,
			role: "viewer",
			passwordHash: null,
			ssoProviderId: t.providerId,
			ssoSubject: "sub-1",
			ssoEmail: email,
			disabledAt: NOW,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email, "sub-1"),
		);
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_disabled_user",
		);
	});

	it("links an existing password user and keeps the password", async () => {
		const email = `link-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const pwHash = await hashPassword(PASSWORD);
		await t.deps.db.insert(users).values({
			username: email,
			role: "viewer",
			passwordHash: pwHash,
			passwordChangedAt: NOW,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email, "sub-link"),
		);
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
		const [user] = await t.deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(user?.ssoSubject).toBe("sub-link");
		expect(user?.passwordHash).toBe(pwHash);
	});

	it("refuses the second provider with identity conflict", async () => {
		const email = `conf-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const a = await setupProvider({ allow: [email] });
		const startedA = await startFlow(a);
		await signFor(
			a,
			validClaims(a.fake.issuer, nonceOf(startedA.location), email, "sub-a"),
		);
		const resA = await callbackRequest(
			a,
			`?code=c&state=${stateOf(startedA.location)}`,
			startedA.flowCookie,
		);
		expect(resA.status).toBe(302);

		const fakeB = await createFakeIdp({
			issuer: "https://other-idp.example.com",
		});
		const depsB = testDeps({
			fetch: fakeB.fetch,
			env: testEnv(),
			now: () => NOW,
		});
		const providerB = newId("ssp", NOW);
		const sealedB = await sealClientSecret(depsB.env, providerB, CLIENT_SECRET);
		await depsB.db.insert(ssoProviders).values({
			id: providerB,
			name: "B",
			issuer: fakeB.issuer,
			clientId: CLIENT_ID,
			clientSecretEnc: sealedB.clientSecretEnc,
			clientSecretFingerprint: sealedB.clientSecretFingerprint,
			enabled: true,
			createdAt: NOW,
			updatedAt: NOW,
		});
		await depsB.db.insert(ssoAllowedEmails).values({
			providerId: providerB,
			email,
			createdAt: NOW,
		});
		const appB = createApp({
			createDeps: () => ({ ...depsB, fetch: fakeB.fetch }),
		});
		const tB: Fixture = {
			fake: fakeB,
			deps: depsB,
			app: appB,
			providerId: providerB,
		};
		const startedB = await startFlow(tB);
		await signFor(tB, {
			iss: fakeB.issuer,
			aud: CLIENT_ID,
			sub: "sub-b",
			exp: Math.floor(NOW / 1000) + 3600,
			iat: Math.floor(NOW / 1000),
			nonce: nonceOf(startedB.location),
			email,
			email_verified: true,
		});
		const resB = await callbackRequest(
			tB,
			`?code=c&state=${stateOf(startedB.location)}`,
			startedB.flowCookie,
		);
		expect(resB.headers.get("location")).toBe(
			"/login?sso_error=sso_identity_conflict",
		);
	});

	it("links the second provider after unlink clears the binding", async () => {
		const email = `relink-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const a = await setupProvider({ allow: [email] });
		await a.deps.db.insert(users).values({
			username: email,
			role: "viewer",
			passwordHash: null,
			ssoProviderId: a.providerId,
			ssoSubject: "sub-old",
			ssoEmail: email,
			createdAt: NOW,
			updatedAt: NOW,
		});
		await a.deps.db
			.update(users)
			.set({ ssoProviderId: null, ssoSubject: null, ssoEmail: null })
			.where(eq(users.username, email));
		const fakeB = await createFakeIdp({
			issuer: "https://relink-idp.example.com",
		});
		const depsB = testDeps({
			fetch: fakeB.fetch,
			env: testEnv(),
			now: () => NOW,
		});
		const providerB = newId("ssp", NOW);
		const sealedB = await sealClientSecret(depsB.env, providerB, CLIENT_SECRET);
		await depsB.db.insert(ssoProviders).values({
			id: providerB,
			name: "B",
			issuer: fakeB.issuer,
			clientId: CLIENT_ID,
			clientSecretEnc: sealedB.clientSecretEnc,
			clientSecretFingerprint: sealedB.clientSecretFingerprint,
			enabled: true,
			createdAt: NOW,
			updatedAt: NOW,
		});
		await depsB.db
			.insert(ssoAllowedEmails)
			.values({ providerId: providerB, email, createdAt: NOW });
		const appB = createApp({
			createDeps: () => ({ ...depsB, fetch: fakeB.fetch }),
		});
		const tB: Fixture = {
			fake: fakeB,
			deps: depsB,
			app: appB,
			providerId: providerB,
		};
		const started = await startFlow(tB);
		const state = stateOf(started.location);
		await signFor(tB, {
			iss: fakeB.issuer,
			aud: CLIENT_ID,
			sub: "sub-new",
			exp: Math.floor(NOW / 1000) + 3600,
			iat: Math.floor(NOW / 1000),
			nonce: nonceOf(started.location),
			email,
			email_verified: true,
		});
		const res = await callbackRequest(
			tB,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
		const [user] = await depsB.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(user?.ssoSubject).toBe("sub-new");
		expect(user?.ssoProviderId).toBe(providerB);
	});

	it("fails when the provider is disabled between start and callback", async () => {
		const email = `gone-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await t.deps.db
			.update(ssoProviders)
			.set({ enabled: false })
			.where(eq(ssoProviders.id, t.providerId));
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email),
		);
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe("/login?sso_error=sso_failed");
		expect(sessionCookieOf(res)).toBe("");
	});

	it("updates the binding email when it changes to another allowlisted email", async () => {
		const oldEmail = `old-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const newEmail = `new-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [oldEmail, newEmail] });
		const username = `bound-${crypto.randomUUID().slice(0, 8)}@x.io`;
		await t.deps.db.insert(users).values({
			username,
			role: "viewer",
			passwordHash: null,
			ssoProviderId: t.providerId,
			ssoSubject: "sub-1",
			ssoEmail: oldEmail,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(t, {
			iss: t.fake.issuer,
			aud: CLIENT_ID,
			sub: "sub-1",
			exp: Math.floor(NOW / 1000) + 3600,
			iat: Math.floor(NOW / 1000),
			nonce: nonceOf(started.location),
			email: newEmail,
			email_verified: true,
		});
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
		const [user] = await t.deps.db
			.select()
			.from(users)
			.where(eq(users.username, username));
		expect(user?.ssoEmail).toBe(newEmail);
	});

	it("creates one user for two concurrent first sign-ins", async () => {
		const email = `race-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const s1 = await startFlow(t, undefined, "203.0.113.11");
		const s2 = await startFlow(t, undefined, "203.0.113.12");
		const n1 = nonceOf(s1.location);
		const n2 = nonceOf(s2.location);
		const tok1 = await t.fake.signIdToken(
			validClaims(t.fake.issuer, n1, email, "sub-race"),
		);
		const tok2 = await t.fake.signIdToken(
			validClaims(t.fake.issuer, n2, email, "sub-race"),
		);
		t.fake.setTokenResponse(
			new Response(JSON.stringify({ id_token: tok1 }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const r1 = await callbackRequest(
			t,
			`?code=c1&state=${stateOf(s1.location)}`,
			s1.flowCookie,
		);
		expect(r1.status).toBe(302);
		t.fake.setTokenResponse(
			new Response(JSON.stringify({ id_token: tok2 }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const r2 = await callbackRequest(
			t,
			`?code=c2&state=${stateOf(s2.location)}`,
			s2.flowCookie,
		);
		expect([302, 302]).toContain(r2.status);
		const rows = await t.deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(rows).toHaveLength(1);
		const audits = await t.deps.db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.resourceId, email));
		expect(audits.filter((a) => a.action === "user.onboarded")).toHaveLength(1);
	});

	it("maps a throwing discovery fetch to unavailable", async () => {
		const t = await setupProvider({ allow: ["a@x.io"] });
		const throwing: typeof fetch = (async () => {
			throw new TypeError("fetch failed");
		}) as typeof fetch;
		const deps = testDeps({ fetch: throwing, env: t.deps.env, now: () => NOW });
		const app = createApp({ createDeps: () => deps });
		const tt: Fixture = { fake: t.fake, deps, app, providerId: t.providerId };
		const started = await startFlow({
			...tt,
			deps,
			app,
			fake: t.fake,
			providerId: t.providerId,
		});
		expect(started.res.headers.get("location")).toBe(
			"/login?sso_error=sso_unavailable",
		);
	});

	it("maps a 400 invalid_grant token error to failed", async () => {
		const email = `bad-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t);
		const state = stateOf(started.location);
		t.fake.setTokenResponse(
			new Response(JSON.stringify({ error: "invalid_grant" }), {
				status: 400,
				headers: { "content-type": "application/json" },
			}),
		);
		const res = await callbackRequest(
			t,
			`?code=bad&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe("/login?sso_error=sso_failed");
	});

	it("rate limits start and rejects tampered cookies", async () => {
		const t = await setupProvider({ allow: ["a@x.io"] });
		const limited = testDeps({
			fetch: t.fake.fetch,
			env: t.deps.env,
			now: () => NOW,
		});
		limited.env = {
			...limited.env,
			LOGIN_LIMITER: {
				limit: async () => ({ success: false }),
			} as unknown as RateLimit,
		};
		const app = createApp({ createDeps: () => limited });
		const res = await app.request(
			`${ORIGIN}/api/admin/v1/auth/sso/${t.providerId}/start`,
			{ method: "GET", headers: { "cf-connecting-ip": "9.9.9.9" } },
			limited.env,
		);
		expect(res.headers.get("location")).toBe("/login?sso_error=sso_failed");

		const started = await startFlow(t);
		const bad = await callbackRequest(
			t,
			"?code=c&state=wrong",
			started.flowCookie,
		);
		expect(bad.headers.get("location")).toBe("/login?sso_error=sso_failed");
	});

	it("sanitizes next to same-origin paths", async () => {
		const email = `safe-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t, "https://evil.com");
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
		expect(res.headers.get("location")).toBe("/");
	});

	it("leaves password login working", async () => {
		const t = await setupProvider({ allow: [] });
		await t.deps.db.insert(users).values({
			username: "local-admin",
			role: "admin",
			passwordHash: await hashPassword(PASSWORD),
			passwordChangedAt: NOW,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const res = await t.app.request(
			`${ORIGIN}/api/admin/v1/auth/login`,
			{
				method: "POST",
				headers: { origin: ORIGIN, "content-type": "application/json" },
				body: JSON.stringify({ username: "local-admin", password: PASSWORD }),
			},
			t.deps.env,
		);
		expect(res.status).toBe(204);
	});
});

describe("sso edge cases for coverage", () => {
	it("starts without an IP header", async () => {
		const t = await setupProvider({ allow: [] });
		const started = await startFlow(t, undefined, "");
		expect(started.res.status).toBe(302);
	});

	it("fails callback with error param and missing code", async () => {
		const t = await setupProvider({ allow: [] });
		const started = await startFlow(t);
		const bad1 = await callbackRequest(
			t,
			"?error=access_denied&state=x",
			started.flowCookie,
		);
		expect(bad1.headers.get("location")).toBe("/login?sso_error=sso_failed");
		const bad2 = await callbackRequest(t, "?code=c", started.flowCookie);
		expect(bad2.headers.get("location")).toBe("/login?sso_error=sso_failed");
	});

	it("maps callback discovery failure to unavailable", async () => {
		const t = await setupProvider({ allow: ["a@x.io"] });
		const started = await startFlow(t);
		const state = stateOf(started.location);
		const { resetOidcCacheForTests } = await import(
			"../../../src/admin/auth/oidc"
		);
		resetOidcCacheForTests();
		const broken: typeof fetch = (async () => {
			throw new TypeError("down");
		}) as typeof fetch;
		const deps = testDeps({ fetch: broken, env: t.deps.env, now: () => NOW });
		const app = createApp({ createDeps: () => deps });
		const res = await app.request(
			`${ORIGIN}/api/admin/v1/auth/sso/callback?code=c&state=${state}`,
			{ method: "GET", headers: { cookie: started.flowCookie } },
			deps.env,
		);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_unavailable",
		);
	});

	it("maps token 500 to unavailable", async () => {
		const email = `tok-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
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
	});

	it("fails a bound sign-in when the allowlist vanishes", async () => {
		const email = `vanish-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		await t.deps.db.insert(users).values({
			username: email,
			role: "viewer",
			passwordHash: null,
			ssoProviderId: t.providerId,
			ssoSubject: "sub-1",
			ssoEmail: email,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email, "sub-1"),
		);
		await beforeNextBatch(t.deps, async () => {
			await t.deps.db.delete(ssoAllowedEmails);
		});
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe("/login?sso_error=sso_failed");
	});

	it("retries to a bound session when linkable bind races", async () => {
		const email = `racebind-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		await t.deps.db.insert(users).values({
			username: email,
			role: "viewer",
			passwordHash: "h",
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email, "sub-new"),
		);
		await beforeNextBatch(t.deps, async () => {
			await t.deps.db
				.update(users)
				.set({
					ssoProviderId: t.providerId,
					ssoSubject: "sub-new",
					ssoEmail: email,
					updatedAt: NOW,
				})
				.where(eq(users.username, email));
		});
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
	});

	it("conflicts when linkable bind races with another binding", async () => {
		const email = `raceconf-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		await t.deps.db.insert(users).values({
			username: email,
			role: "viewer",
			passwordHash: "h",
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email, "sub-new"),
		);
		await beforeNextBatch(t.deps, async () => {
			await t.deps.db
				.update(users)
				.set({
					ssoProviderId: t.providerId,
					ssoSubject: "sub-other",
					ssoEmail: email,
					updatedAt: NOW,
				})
				.where(eq(users.username, email));
		});
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_identity_conflict",
		);
	});

	it("links after a concurrent password user appears", async () => {
		const email = `concpw-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email, "sub-1"),
		);
		await beforeNextBatch(t.deps, async () => {
			await t.deps.db.insert(users).values({
				username: email,
				role: "viewer",
				passwordHash: "h",
				createdAt: NOW,
				updatedAt: NOW,
			});
		});
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
	});

	it("conflicts when a concurrent bound user takes the username", async () => {
		const email = `conctaken-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email, "sub-1"),
		);
		await beforeNextBatch(t.deps, async () => {
			await t.deps.db.insert(users).values({
				username: email,
				role: "viewer",
				passwordHash: null,
				ssoProviderId: t.providerId,
				ssoSubject: "sub-other",
				ssoEmail: email,
				createdAt: NOW,
				updatedAt: NOW,
			});
		});
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_identity_conflict",
		);
	});
	it("fails a bound email-change when the new allowlist vanishes", async () => {
		const oldEmail = `oldv-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const newEmail = `newv-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [oldEmail, newEmail] });
		const username = `boundv-${crypto.randomUUID().slice(0, 8)}@x.io`;
		await t.deps.db.insert(users).values({
			username,
			role: "viewer",
			passwordHash: null,
			ssoProviderId: t.providerId,
			ssoSubject: "sub-1",
			ssoEmail: oldEmail,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(t, {
			iss: t.fake.issuer,
			aud: CLIENT_ID,
			sub: "sub-1",
			exp: Math.floor(NOW / 1000) + 3600,
			iat: Math.floor(NOW / 1000),
			nonce: nonceOf(started.location),
			email: newEmail,
			email_verified: true,
		});
		await beforeNextBatch(t.deps, async () => {
			await t.deps.db.delete(ssoAllowedEmails);
		});
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe("/login?sso_error=sso_failed");
	});

	it("succeeds provision retry when a concurrent bound user appears", async () => {
		const email = `concbound-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email, "sub-1"),
		);
		await beforeNextBatch(t.deps, async () => {
			await t.deps.db.insert(users).values({
				username: email,
				role: "viewer",
				passwordHash: null,
				ssoProviderId: t.providerId,
				ssoSubject: "sub-1",
				ssoEmail: email,
				createdAt: NOW,
				updatedAt: NOW,
			});
		});
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.status).toBe(302);
	});

	it("conflicts when linkable bind races with another bind", async () => {
		const email = `racerace-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t);
		const state = stateOf(started.location);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email, "sub-1"),
		);
		await beforeNextBatch(t.deps, async () => {
			await t.deps.db.insert(users).values({
				username: email,
				role: "viewer",
				passwordHash: "h",
				createdAt: NOW,
				updatedAt: NOW,
			});
			await beforeNextBatch(t.deps, async () => {
				await t.deps.db
					.update(users)
					.set({
						ssoProviderId: t.providerId,
						ssoSubject: "sub-other",
						ssoEmail: email,
						updatedAt: NOW,
					})
					.where(eq(users.username, email));
			});
		});
		const res = await callbackRequest(
			t,
			`?code=c&state=${state}`,
			started.flowCookie,
		);
		expect(res.headers.get("location")).toBe(
			"/login?sso_error=sso_identity_conflict",
		);
	});
});
