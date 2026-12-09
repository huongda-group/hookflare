import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
import {
	adminApp,
	auditRows,
	beforeNextBatch,
	seedAdminProject,
} from "../../helpers/admin";
import { testDeps } from "../../helpers/deps";
import { testEnv } from "../../helpers/env";
import { createFakeIdp } from "../../helpers/fake-idp";

const ORIGIN = "https://hooks.example.com";
const CLIENT_ID = "hookflare-e2e";
const CLIENT_SECRET = "e2e-secret";
const NOW = 1_800_000_000_000;
const PASSWORD = "correct-horse-battery";
const UNKNOWN_PROVIDER = "ssp_00000000000000000000000000";
const UNREADABLE_SECRET = "not-a-valid-ciphertext";

type Fixture = {
	fake: Awaited<ReturnType<typeof createFakeIdp>>;
	deps: Deps;
	app: ReturnType<typeof createApp>;
	providerId: string;
};

async function setupProvider(
	opts: { allow: string[]; enabled?: boolean; issuer?: string } = {
		allow: [],
	},
): Promise<Fixture> {
	resetOidcCacheForTests();
	const fake = await createFakeIdp(
		opts.issuer === undefined ? {} : { issuer: opts.issuer },
	);
	const deps = testDeps({
		fetch: fake.fetch,
		env: testEnv(),
		now: () => NOW,
	});
	const providerId = newId("ssp", NOW);
	const sealed = await sealClientSecret(deps.env, providerId, CLIENT_SECRET);
	await deps.db.insert(ssoProviders).values({
		id: providerId,
		name: `Fake IdP ${providerId.slice(-6)}`,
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

function withDeps(t: Fixture, deps: Deps): Fixture {
	return { ...t, deps, app: createApp({ createDeps: () => deps }) };
}

function rejectingLimiter(): RateLimit {
	return {
		limit: async () => ({ success: false }),
	} as unknown as RateLimit;
}

const throwingFetch: typeof fetch = (async () => {
	throw new TypeError("provider down");
}) as typeof fetch;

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
		setCookie,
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

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

async function signFor(t: Fixture, claims: Record<string, unknown>) {
	const idToken = await t.fake.signIdToken(claims);
	t.fake.setTokenResponse(jsonResponse({ id_token: idToken }));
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

async function completeFlow(
	t: Fixture,
	email: string,
	sub = "sub-1",
	next?: string,
) {
	const started = await startFlow(t, next);
	await signFor(
		t,
		validClaims(t.fake.issuer, nonceOf(started.location), email, sub),
	);
	return callbackRequest(
		t,
		`?code=c&state=${stateOf(started.location)}`,
		started.flowCookie,
	);
}

async function sessionCount(deps: Deps): Promise<number> {
	return (await deps.db.select().from(sessions)).length;
}

function setCookiesOf(res: Response): string[] {
	return res.headers.getSetCookie?.() ?? [res.headers.get("set-cookie") ?? ""];
}

function sessionCookieOf(res: Response): string {
	const found = setCookiesOf(res).find((h) =>
		h.startsWith("hookflare_session="),
	);
	return (found?.split(";")[0] ?? "").trim();
}

function flowClearOf(res: Response): string | undefined {
	return setCookiesOf(res).find((h) => h.startsWith("hookflare_sso="));
}

async function expectRefused(
	deps: Deps,
	res: Response,
	code: string,
	sessionsBefore = 0,
) {
	expect(res.status).toBe(302);
	expect(res.headers.get("location")).toBe(`/login?sso_error=${code}`);
	expect(sessionCookieOf(res)).toBe("");
	expect(await sessionCount(deps)).toBe(sessionsBefore);
	expect(flowClearOf(res)).toMatch(/Max-Age=0/i);
}

function captureLogs() {
	const lines: string[] = [];
	const spies = (["log", "warn", "error"] as const).map((level) =>
		vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		}),
	);
	return {
		lines,
		restore: () => {
			for (const spy of spies) spy.mockRestore();
		},
	};
}

async function breakStoredSecret(t: Fixture) {
	await t.deps.db
		.update(ssoProviders)
		.set({ clientSecretEnc: UNREADABLE_SECRET })
		.where(eq(ssoProviders.id, t.providerId));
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
			`/api/admin/v1/auth/sso/${UNKNOWN_PROVIDER}/start`,
		);
		expect(res.status).toBe(404);
		expect(res.headers.get("set-cookie")).toBeNull();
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
		expect(res.headers.get("set-cookie")).toBeNull();
	});

	it("redirects to the provider with PKCE, the shared callback URI, and a sealed flow cookie", async () => {
		const t = await setupProvider({ allow: [] });
		const { res, location, setCookie, flowCookie } = await startFlow(
			t,
			"/events?x=1",
		);
		expect(res.status).toBe(302);
		const url = new URL(location ?? "");
		expect(`${url.origin}${url.pathname}`).toBe(`${t.fake.issuer}/authorize`);
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
		expect(url.searchParams.get("redirect_uri")).toBe(
			`${ORIGIN}/api/admin/v1/auth/sso/callback`,
		);
		expect(url.searchParams.get("scope")?.split(" ")).toEqual(
			expect.arrayContaining(["openid", "email"]),
		);
		expect(url.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(url.searchParams.get("nonce")).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(flowCookie.startsWith("hookflare_sso=")).toBe(true);
		expect(setCookie).toMatch(/HttpOnly/i);
		expect(setCookie).toMatch(/Secure/i);
		expect(setCookie).toMatch(/SameSite=Lax/i);
		expect(setCookie).toMatch(/Path=\/api\/admin\/v1\/auth\/sso/);
		expect(setCookie).toMatch(/Max-Age=600/);
	});

	it("rate limits before reading the provider", async () => {
		const t = await setupProvider({ allow: [] });
		const limited = withDeps(
			t,
			testDeps({
				fetch: t.fake.fetch,
				env: { ...t.deps.env, LOGIN_LIMITER: rejectingLimiter() },
				now: () => NOW,
			}),
		);
		const select = vi.spyOn(limited.deps.db, "select");
		const known = await startFlow(limited);
		expect(known.res.status).toBe(302);
		expect(known.location).toBe("/login?sso_error=sso_failed");
		expect(known.flowCookie).toBe("");
		const unknown = await request(
			limited.deps,
			limited.app,
			"GET",
			`/api/admin/v1/auth/sso/${UNKNOWN_PROVIDER}/start`,
			{ headers: { "cf-connecting-ip": "203.0.113.9" } },
		);
		expect(unknown.status).toBe(302);
		expect(unknown.headers.get("location")).toBe("/login?sso_error=sso_failed");
		expect(select).not.toHaveBeenCalled();
	});

	it("redirects with sso_unavailable when the stored secret cannot be decrypted", async () => {
		const t = await setupProvider({ allow: [] });
		await breakStoredSecret(t);
		const logs = captureLogs();
		try {
			const started = await startFlow(t);
			expect(started.res.status).toBe(302);
			expect(started.location).toBe("/login?sso_error=sso_unavailable");
			expect(started.flowCookie).toBe("");
			expect(
				logs.lines.some(
					(l) =>
						l.includes("admin.sso_login_failed") &&
						l.includes("provider_secret_unreadable"),
				),
			).toBe(true);
			expect(logs.lines.some((l) => l.includes(UNREADABLE_SECRET))).toBe(false);
		} finally {
			logs.restore();
		}
	});

	it("starts without an IP header", async () => {
		const t = await setupProvider({ allow: [] });
		const started = await startFlow(t, undefined, "");
		expect(started.res.status).toBe(302);
		expect(started.location).toContain("/authorize");
	});
});

describe("sso callback", () => {
	it("provisions a viewer for an allowlisted new email", async () => {
		const email = `new-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const res = await completeFlow(t, email, "sub-1", "/events?x=1");
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("/events?x=1");
		const cookie = sessionCookieOf(res);
		expect(cookie.startsWith("hookflare_session=")).toBe(true);
		expect(await sessionCount(t.deps)).toBe(1);
		expect(flowClearOf(res)).toMatch(/Max-Age=0/i);
		const me = await request(t.deps, t.app, "GET", "/api/admin/v1/me", {
			headers: { cookie },
		});
		expect(me.status).toBe(200);
		const [user] = await t.deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(user?.role).toBe("viewer");
		expect(user?.passwordHash).toBeNull();
		expect(user?.ssoProviderId).toBe(t.providerId);
		expect(user?.ssoSubject).toBe("sub-1");
		const audits = await auditRows(t.deps, email);
		expect(audits).toHaveLength(1);
		expect(audits[0].action).toBe("user.onboarded");
		expect(audits[0].diffJson).toMatchObject({
			via: "sso",
			provider_id: t.providerId,
		});
	});

	it("refuses an email not on the allowlist", async () => {
		const t = await setupProvider({ allow: ["allowed@x.io"] });
		const res = await completeFlow(t, "stranger@example.com");
		await expectRefused(t.deps, res, "sso_not_allowed");
		expect(await t.deps.db.select().from(users)).toEqual([]);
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
		const res = await completeFlow(t, email, "sub-1");
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("/");
		expect(sessionCookieOf(res)).not.toBe("");
		expect(await sessionCount(t.deps)).toBe(1);
		expect(flowClearOf(res)).toMatch(/Max-Age=0/i);
		expect(await auditRows(t.deps, email)).toEqual([]);
	});

	it.each(["bound", "linkable"] as const)(
		"refuses a disabled %s user",
		async (kind) => {
			const email = `dis-${kind}-${crypto.randomUUID().slice(0, 8)}@x.io`;
			const t = await setupProvider({ allow: [email] });
			const bound = kind === "bound";
			await t.deps.db.insert(users).values({
				username: email,
				role: "viewer",
				passwordHash: bound ? null : await hashPassword(PASSWORD),
				ssoProviderId: bound ? t.providerId : null,
				ssoSubject: bound ? "sub-1" : null,
				ssoEmail: bound ? email : null,
				disabledAt: NOW,
				createdAt: NOW,
				updatedAt: NOW,
			});
			const res = await completeFlow(t, email, "sub-1");
			await expectRefused(t.deps, res, "sso_disabled_user");
			const [user] = await t.deps.db
				.select()
				.from(users)
				.where(eq(users.username, email));
			expect(user?.ssoSubject).toBe(bound ? "sub-1" : null);
		},
	);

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
		const res = await completeFlow(t, email, "sub-link");
		expect(res.status).toBe(302);
		expect(sessionCookieOf(res)).not.toBe("");
		const [user] = await t.deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(user?.ssoSubject).toBe("sub-link");
		expect(user?.passwordHash).toBe(pwHash);
		const audits = await auditRows(t.deps, email);
		expect(audits).toHaveLength(1);
		expect(audits[0].action).toBe("user.sso_linked");
		expect(audits[0].actor).toBe(email);
		expect(audits[0].diffJson).toEqual({
			provider_id: t.providerId,
			email,
		});
	});

	it("refuses provider B until an admin unlinks the account provider A created", async () => {
		const email = `relink-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const a = await setupProvider({ allow: [email] });
		const first = await completeFlow(a, email, "sub-a");
		expect(first.status).toBe(302);
		expect(sessionCookieOf(first)).not.toBe("");
		const b = await setupProvider({
			allow: [email],
			issuer: "https://other-idp.example.com",
		});
		const refused = await completeFlow(b, email, "sub-b");
		await expectRefused(b.deps, refused, "sso_identity_conflict", 1);
		await seedAdminProject();
		const admin = await adminApp(b.deps, { role: "admin" });
		const unlinked = await admin.request(
			"POST",
			`/users/${encodeURIComponent(email)}/sso/unlink`,
		);
		expect(unlinked.status).toBe(200);
		const [cleared] = await b.deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(cleared?.ssoProviderId).toBeNull();
		const linked = await completeFlow(b, email, "sub-b");
		expect(linked.status).toBe(302);
		expect(linked.headers.get("location")).toBe("/");
		expect(sessionCookieOf(linked)).not.toBe("");
		const [user] = await b.deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(user?.ssoProviderId).toBe(b.providerId);
		expect(user?.ssoSubject).toBe("sub-b");
		const audits = await auditRows(b.deps, email);
		expect(audits.map((row) => row.action)).toEqual(
			expect.arrayContaining(["user.onboarded", "user.sso_unlinked"]),
		);
	});

	it("fails when the provider is disabled between start and callback", async () => {
		const email = `gone-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t);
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
			`?code=c&state=${stateOf(started.location)}`,
			started.flowCookie,
		);
		await expectRefused(t.deps, res, "sso_failed");
	});

	it("maps an undecryptable secret at callback time to unavailable", async () => {
		const email = `broken-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t);
		await breakStoredSecret(t);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email),
		);
		const res = await callbackRequest(
			t,
			`?code=c&state=${stateOf(started.location)}`,
			started.flowCookie,
		);
		await expectRefused(t.deps, res, "sso_unavailable");
		expect(await t.deps.db.select().from(users)).toEqual([]);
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
		const res = await completeFlow(t, newEmail, "sub-1");
		expect(res.status).toBe(302);
		expect(sessionCookieOf(res)).not.toBe("");
		expect(flowClearOf(res)).toMatch(/Max-Age=0/i);
		const [user] = await t.deps.db
			.select()
			.from(users)
			.where(eq(users.username, username));
		expect(user?.ssoEmail).toBe(newEmail);
		const audits = await auditRows(t.deps, username);
		expect(audits).toHaveLength(1);
		expect(audits[0].action).toBe("user.sso_email_changed");
		expect(audits[0].diffJson).toEqual({
			provider_id: t.providerId,
			from: oldEmail,
			to: newEmail,
		});
	});

	it("creates one user for two concurrent first sign-ins", async () => {
		const email = `race-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const s1 = await startFlow(t, "/events", "203.0.113.11");
		const s2 = await startFlow(t, "/events", "203.0.113.12");
		const tokens = new Map([
			[
				"c1",
				await t.fake.signIdToken(
					validClaims(t.fake.issuer, nonceOf(s1.location), email, "sub-race"),
				),
			],
			[
				"c2",
				await t.fake.signIdToken(
					validClaims(t.fake.issuer, nonceOf(s2.location), email, "sub-race"),
				),
			],
		]);
		t.fake.setTokenResponse(async (req) => {
			const code = String((await req.formData()).get("code"));
			return jsonResponse({ id_token: tokens.get(code) });
		});
		const [r1, r2] = await Promise.all([
			callbackRequest(
				t,
				`?code=c1&state=${stateOf(s1.location)}`,
				s1.flowCookie,
			),
			callbackRequest(
				t,
				`?code=c2&state=${stateOf(s2.location)}`,
				s2.flowCookie,
			),
		]);
		for (const res of [r1, r2]) {
			expect(res.status).toBe(302);
			expect(res.headers.get("location")).toBe("/events");
			expect(sessionCookieOf(res).startsWith("hookflare_session=")).toBe(true);
		}
		expect(sessionCookieOf(r1)).not.toBe(sessionCookieOf(r2));
		const rows = await t.deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(rows).toHaveLength(1);
		const audits = await auditRows(t.deps, email);
		expect(audits.filter((a) => a.action === "user.onboarded")).toHaveLength(1);
		expect(await sessionCount(t.deps)).toBe(2);
		for (const res of [r1, r2]) {
			const me = await request(t.deps, t.app, "GET", "/api/admin/v1/me", {
				headers: { cookie: sessionCookieOf(res) },
			});
			expect(me.status).toBe(200);
		}
	});

	it("maps a 400 invalid_grant token error to failed", async () => {
		const email = `bad-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t);
		t.fake.setTokenResponse(jsonResponse({ error: "invalid_grant" }, 400));
		const res = await callbackRequest(
			t,
			`?code=bad&state=${stateOf(started.location)}`,
			started.flowCookie,
		);
		await expectRefused(t.deps, res, "sso_failed");
	});

	it("refuses an ID token with the wrong nonce", async () => {
		const email = `nonce-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t);
		await signFor(t, validClaims(t.fake.issuer, "wrong-nonce", email));
		const res = await callbackRequest(
			t,
			`?code=c&state=${stateOf(started.location)}`,
			started.flowCookie,
		);
		await expectRefused(t.deps, res, "sso_failed");
		expect(await t.deps.db.select().from(users)).toEqual([]);
	});

	it("rejects a missing flow cookie", async () => {
		const email = `nocookie-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email),
		);
		const res = await callbackRequest(
			t,
			`?code=c&state=${stateOf(started.location)}`,
			"",
		);
		await expectRefused(t.deps, res, "sso_failed");
	});

	it("rejects a tampered flow cookie", async () => {
		const email = `tamper-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email),
		);
		const raw = started.flowCookie;
		const at = raw.indexOf("=") + 11;
		const tampered = `${raw.slice(0, at)}${raw[at] === "A" ? "g" : "A"}${raw.slice(at + 1)}`;
		expect(tampered).not.toBe(raw);
		const res = await callbackRequest(
			t,
			`?code=c&state=${stateOf(started.location)}`,
			tampered,
		);
		await expectRefused(t.deps, res, "sso_failed");
	});

	it("rejects a state mismatch", async () => {
		const email = `state-${crypto.randomUUID().slice(0, 8)}@x.io`;
		const t = await setupProvider({ allow: [email] });
		const started = await startFlow(t);
		await signFor(
			t,
			validClaims(t.fake.issuer, nonceOf(started.location), email),
		);
		const res = await callbackRequest(
			t,
			"?code=c&state=wrong-state",
			started.flowCookie,
		);
		await expectRefused(t.deps, res, "sso_failed");
	});

	it("keeps only a safe same-origin next on success", async () => {
		for (const next of [
			"//evil.com",
			"https://evil.com",
			"/\\evil.com",
			"/login",
		]) {
			const tag = crypto.randomUUID().slice(0, 8);
			const email = `safe-${tag}@x.io`;
			const t = await setupProvider({
				allow: [email],
				issuer: `https://idp-${tag}.example.com`,
			});
			const res = await completeFlow(t, email, `sub-${email}`, next);
			expect(res.status, next).toBe(302);
			expect(res.headers.get("location"), next).toBe("/");
		}
	});

	it("leaves password login working while the provider is down", async () => {
		const t = await setupProvider({ allow: [] });
		await t.deps.db.insert(users).values({
			username: "local-admin",
			role: "admin",
			passwordHash: await hashPassword(PASSWORD),
			passwordChangedAt: NOW,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const down = withDeps(
			t,
			testDeps({ fetch: throwingFetch, env: t.deps.env, now: () => NOW }),
		);
		const started = await startFlow(down);
		expect(started.location).toBe("/login?sso_error=sso_unavailable");
		const res = await down.app.request(
			`${ORIGIN}/api/admin/v1/auth/login`,
			{
				method: "POST",
				headers: { origin: ORIGIN, "content-type": "application/json" },
				body: JSON.stringify({ username: "local-admin", password: PASSWORD }),
			},
			down.deps.env,
		);
		expect(res.status).toBe(204);
		expect(sessionCookieOf(res).startsWith("hookflare_session=")).toBe(true);
	});

	it("never logs secrets across success and failure", async () => {
		const logs = captureLogs();
		try {
			const email = `logged-${crypto.randomUUID().slice(0, 8)}@x.io`;
			const t = await setupProvider({ allow: [email] });
			const code = `code-${crypto.randomUUID()}`;
			const accessToken = `at-${crypto.randomUUID()}`;
			const started = await startFlow(t);
			const state = stateOf(started.location) ?? "";
			const nonce = nonceOf(started.location);
			const idToken = await t.fake.signIdToken(
				validClaims(t.fake.issuer, nonce, email),
			);
			t.fake.setTokenResponse(
				jsonResponse({
					id_token: idToken,
					access_token: accessToken,
					token_type: "Bearer",
				}),
			);
			const ok = await callbackRequest(
				t,
				`?code=${code}&state=${state}`,
				started.flowCookie,
			);
			expect(ok.status).toBe(302);
			expect(ok.headers.get("location")).toBe("/");
			const sessionToken = sessionCookieOf(ok).split("=")[1] ?? "";
			expect(sessionToken).not.toBe("");
			const mismatch = await callbackRequest(
				t,
				`?code=${code}&state=wrong-${state}`,
				started.flowCookie,
			);
			expect(mismatch.headers.get("location")).toBe(
				"/login?sso_error=sso_failed",
			);
			const again = await startFlow(t);
			t.fake.setTokenResponse(jsonResponse({ error: "invalid_grant" }, 400));
			const rejected = await callbackRequest(
				t,
				`?code=${code}&state=${stateOf(again.location)}`,
				again.flowCookie,
			);
			expect(rejected.headers.get("location")).toBe(
				"/login?sso_error=sso_failed",
			);
			const flowSecret = started.flowCookie.split("=")[1] ?? "";
			for (const secret of [
				code,
				idToken,
				accessToken,
				state,
				nonce,
				CLIENT_SECRET,
				sessionToken,
				flowSecret,
			]) {
				expect(
					logs.lines.some((line) => line.includes(secret)),
					`log contains ${secret.slice(0, 12)}…`,
				).toBe(false);
			}
			expect(logs.lines.some((l) => l.includes("admin.sso_login_ok"))).toBe(
				true,
			);
			expect(logs.lines.some((l) => l.includes("admin.sso_login_failed"))).toBe(
				true,
			);
		} finally {
			logs.restore();
		}
	});
});

describe("sso edge cases for coverage", () => {
	it("fails callback with error param and missing code", async () => {
		const t = await setupProvider({ allow: [] });
		const started = await startFlow(t);
		const bad1 = await callbackRequest(
			t,
			"?error=access_denied&state=x",
			started.flowCookie,
		);
		await expectRefused(t.deps, bad1, "sso_failed");
		const bad2 = await callbackRequest(t, "?code=c", started.flowCookie);
		await expectRefused(t.deps, bad2, "sso_failed");
	});

	it("maps callback discovery failure to unavailable", async () => {
		const t = await setupProvider({ allow: ["a@x.io"] });
		const started = await startFlow(t);
		resetOidcCacheForTests();
		const down = withDeps(
			t,
			testDeps({ fetch: throwingFetch, env: t.deps.env, now: () => NOW }),
		);
		const res = await callbackRequest(
			down,
			`?code=c&state=${stateOf(started.location)}`,
			started.flowCookie,
		);
		await expectRefused(down.deps, res, "sso_unavailable");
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
		await expectRefused(t.deps, res, "sso_unavailable");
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
		await expectRefused(t.deps, res, "sso_failed");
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
		await expectRefused(t.deps, res, "sso_identity_conflict");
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
		await expectRefused(t.deps, res, "sso_identity_conflict");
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
		await expectRefused(t.deps, res, "sso_failed");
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
		await expectRefused(t.deps, res, "sso_identity_conflict");
	});
});
