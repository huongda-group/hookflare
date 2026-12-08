import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomToken, sha256Hex } from "../../../src/admin/auth/secrets";
import { createApp } from "../../../src/app";
import {
	findTokenActor,
	insertApiTokenStmt,
} from "../../../src/core/db/api-tokens";
import {
	apiTokens,
	auditLogs,
	sessions,
	ssoAllowedEmails,
	ssoProviders,
	users,
} from "../../../src/core/db/schema";
import {
	findSessionActor,
	insertSessionStmt,
} from "../../../src/core/db/sessions";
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
import { faultyDeps } from "../../helpers/faults";

const T0 = 1_800_000_000_000;
const CLIENT_ID = "cid";
const CLIENT_SECRET = "super-secret-value-123";

async function seedProvider(
	deps: Deps,
	opts: {
		name?: string;
		issuer?: string;
		enabled?: boolean;
		secret?: string;
	} = {},
) {
	const now = deps.now();
	const id = newId("ssp", now);
	const secret = opts.secret ?? CLIENT_SECRET;
	const sealed = await sealClientSecret(deps.env, id, secret);
	await deps.db.insert(ssoProviders).values({
		id,
		name: opts.name ?? `P-${id.slice(-4)}`,
		issuer: opts.issuer ?? `https://${id.slice(-4)}.example.com`,
		clientId: CLIENT_ID,
		clientSecretEnc: sealed.clientSecretEnc,
		clientSecretFingerprint: sealed.clientSecretFingerprint,
		enabled: opts.enabled ?? true,
		createdAt: now,
		updatedAt: now,
	});
	return { id, secret, fingerprint: sealed.clientSecretFingerprint };
}

async function seedBoundUser(
	deps: Deps,
	providerId: string,
	email: string,
	role: "admin" | "viewer" | "operator" = "viewer",
) {
	const now = deps.now();
	await deps.db.insert(users).values({
		username: email,
		role,
		passwordHash: null,
		ssoProviderId: providerId,
		ssoSubject: `sub-${email}`,
		ssoEmail: email,
		createdAt: now,
		updatedAt: now,
	});
	const h = `h-${email}`;
	await insertSessionStmt(deps.db, { idHash: h, username: email, now });
	const tok = {
		id: newId("tok", now),
		tokenHash: `hash-${email}`,
		username: email,
		name: "t",
		createdAt: now,
		expiresAt: null,
		lastUsedAt: null,
		revokedAt: null,
	};
	await insertApiTokenStmt(deps.db, tok);
	return { sessionHash: h, tokenId: tok.id };
}

async function accessOf(deps: Deps, username: string) {
	const sessionRows = await deps.db
		.select({ idHash: sessions.idHash })
		.from(sessions)
		.where(eq(sessions.username, username));
	const tokenRows = await deps.db
		.select({ revokedAt: apiTokens.revokedAt })
		.from(apiTokens)
		.where(eq(apiTokens.username, username));
	return {
		sessions: sessionRows.length,
		tokens: tokenRows.map((t) => t.revokedAt),
	};
}

async function seedToken(deps: Deps, username: string) {
	const now = deps.now();
	await insertApiTokenStmt(deps.db, {
		id: newId("tok", now),
		tokenHash: `hash-extra-${username}`,
		username,
		name: "t",
		createdAt: now,
		expiresAt: null,
		lastUsedAt: null,
		revokedAt: null,
	});
}

beforeEach(async () => {
	const { db } = testDeps();
	await db.delete(sessions);
	await db.delete(apiTokens);
	await db.delete(auditLogs);
	await db.delete(users);
	await db.delete(ssoAllowedEmails);
	await db.delete(ssoProviders);
	await seedAdminProject();
});

describe("sso providers permissions", () => {
	it("forbids viewers and operators on every route", async () => {
		const deps = testDeps({ now: () => T0 });
		const { id } = await seedProvider(deps);
		for (const role of ["viewer", "operator"] as const) {
			const api = await adminApp(deps, { role });
			expect((await api.request("GET", "/sso-providers")).status).toBe(403);
			expect(
				(
					await api.request("POST", "/sso-providers", {
						name: "x",
						issuer: "https://x.example.com",
						client_id: "c",
						client_secret: "s",
					})
				).status,
			).toBe(403);
			expect(
				(await api.request("PATCH", `/sso-providers/${id}`, { name: "y" }))
					.status,
			).toBe(403);
			expect((await api.request("DELETE", `/sso-providers/${id}`)).status).toBe(
				403,
			);
			expect(
				(await api.request("GET", `/sso-providers/${id}/emails`)).status,
			).toBe(403);
			expect(
				(
					await api.request("PUT", `/sso-providers/${id}/emails`, {
						emails: [],
					})
				).status,
			).toBe(403);
		}
	});
});

describe("sso providers CRUD", () => {
	it("creates with a fingerprint and never returns the secret", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("POST", "/sso-providers", {
			name: "Acme",
			issuer: "https://acme.example.com",
			client_id: "cid",
			client_secret: CLIENT_SECRET,
		});
		expect(res.status).toBe(201);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.client_secret_fingerprint).toBeDefined();
		expect(JSON.stringify(body)).not.toContain(CLIENT_SECRET);
		const audits = await auditRows(deps, body.id as string);
		expect(JSON.stringify(audits)).not.toContain(CLIENT_SECRET);
		expect(audits[0]).toMatchObject({ action: "sso_provider.created" });
	});

	it("rejects duplicate name and issuer with 409", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		await api.request("POST", "/sso-providers", {
			name: "Acme",
			issuer: "https://acme.example.com",
			client_id: "cid",
			client_secret: "s1",
		});
		const dupName = await api.request("POST", "/sso-providers", {
			name: "Acme",
			issuer: "https://other.example.com",
			client_id: "cid",
			client_secret: "s2",
		});
		expect(dupName.status).toBe(409);
		const dupIssuer = await api.request("POST", "/sso-providers", {
			name: "Other",
			issuer: "https://acme.example.com",
			client_id: "cid",
			client_secret: "s3",
		});
		expect(dupIssuer.status).toBe(409);
	});

	it("keeps the secret on name-only patch", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const created = (await (
			await api.request("POST", "/sso-providers", {
				name: "Acme",
				issuer: "https://acme.example.com",
				client_id: "cid",
				client_secret: CLIENT_SECRET,
			})
		).json()) as { id: string };
		const patched = await api.request("PATCH", `/sso-providers/${created.id}`, {
			name: "Acme2",
		});
		expect(patched.status).toBe(200);
		const { loadEnabledProviderResult } = await import(
			"../../../src/core/sso-providers"
		);
		await expect(
			loadEnabledProviderResult(deps.db, deps.env, created.id),
		).resolves.toMatchObject({
			kind: "ok",
			config: { clientSecret: CLIENT_SECRET },
		});
	});

	it("rejects an issuer change with 400", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const created = (await (
			await api.request("POST", "/sso-providers", {
				name: "Acme",
				issuer: "https://acme.example.com",
				client_id: "cid",
				client_secret: "s",
			})
		).json()) as { id: string };
		const res = await api.request("PATCH", `/sso-providers/${created.id}`, {
			issuer: "https://other.example.com",
		});
		expect(res.status).toBe(400);
	});

	it("disabling revokes bound sessions and tokens", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		await deps.db.insert(users).values({
			username: "admin@x.io",
			role: "admin",
			passwordHash: "h",
			createdAt: T0,
			updatedAt: T0,
		});
		const { id } = await seedProvider(deps, {
			name: "P",
			issuer: "https://p.example.com",
		});
		const email = "bound@x.io";
		await deps.db
			.insert(ssoAllowedEmails)
			.values({ providerId: id, email, createdAt: T0 });
		await seedBoundUser(deps, id, email);
		expect(await accessOf(deps, email)).toEqual({
			sessions: 1,
			tokens: [null],
		});
		const res = await api.request("PATCH", `/sso-providers/${id}`, {
			enabled: false,
		});
		expect(res.status).toBe(200);
		expect(await accessOf(deps, email)).toEqual({
			sessions: 0,
			tokens: [T0 + 1],
		});
	});

	it("refuses to disable the only proven admin path with 409", async () => {
		const deps = testDeps({ now: () => T0 });
		const { id } = await seedProvider(deps, {
			name: "P",
			issuer: "https://p.example.com",
		});
		const email = "sole@x.io";
		await deps.db
			.insert(ssoAllowedEmails)
			.values({ providerId: id, email, createdAt: T0 });
		await deps.db.insert(users).values({
			username: email,
			role: "admin",
			passwordHash: null,
			ssoProviderId: id,
			ssoSubject: `sub-${email}`,
			ssoEmail: email,
			createdAt: T0,
			updatedAt: T0,
		});
		const token = randomToken();
		await insertSessionStmt(deps.db, {
			idHash: await sha256Hex(token),
			username: email,
			now: T0,
		});
		await seedToken(deps, email);
		const app = createApp({ createDeps: () => deps });
		const res = await app.request(
			`https://hookflare.example.com/api/admin/v1/sso-providers/${id}`,
			{
				method: "PATCH",
				headers: {
					cookie: `hookflare_session=${token}`,
					origin: "https://hookflare.example.com",
					"content-type": "application/json",
				},
				body: JSON.stringify({ enabled: false }),
			},
			deps.env,
		);
		expect(res.status).toBe(409);
		expect(((await res.json()) as { error: string }).error).toBe("last_admin");
		const [row] = await deps.db
			.select()
			.from(ssoProviders)
			.where(eq(ssoProviders.id, id));
		expect(row?.enabled).toBe(true);
		expect(await accessOf(deps, email)).toEqual({
			sessions: 1,
			tokens: [null],
		});
	});

	it("delete with sole SSO admin fails, with password admin succeeds and unbinds", async () => {
		const soloDeps = testDeps({ now: () => T0 });
		const soloP = await seedProvider(soloDeps, {
			name: "P",
			issuer: "https://p.example.com",
		});
		const soloEmail = "solo@x.io";
		await soloDeps.db
			.insert(ssoAllowedEmails)
			.values({ providerId: soloP.id, email: soloEmail, createdAt: T0 });
		await soloDeps.db.insert(users).values({
			username: soloEmail,
			role: "admin",
			passwordHash: null,
			ssoProviderId: soloP.id,
			ssoSubject: `sub-${soloEmail}`,
			ssoEmail: soloEmail,
			createdAt: T0,
			updatedAt: T0,
		});
		const soloToken = randomToken();
		await insertSessionStmt(soloDeps.db, {
			idHash: await sha256Hex(soloToken),
			username: soloEmail,
			now: T0,
		});
		await seedToken(soloDeps, soloEmail);
		const soloApp = createApp({ createDeps: () => soloDeps });
		const fail = await soloApp.request(
			`https://hookflare.example.com/api/admin/v1/sso-providers/${soloP.id}`,
			{
				method: "DELETE",
				headers: {
					cookie: `hookflare_session=${soloToken}`,
					origin: "https://hookflare.example.com",
					"content-type": "application/json",
				},
				body: JSON.stringify({}),
			},
			soloDeps.env,
		);
		expect(fail.status).toBe(409);
		expect(await fail.json()).toEqual({ error: "last_admin" });
		expect(await accessOf(soloDeps, soloEmail)).toEqual({
			sessions: 1,
			tokens: [null],
		});
		const [soloUser] = await soloDeps.db
			.select()
			.from(users)
			.where(eq(users.username, soloEmail));
		expect(soloUser?.ssoProviderId).toBe(soloP.id);

		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const { id } = await seedProvider(deps, {
			name: "P2",
			issuer: "https://p2.example.com",
		});
		const email = "bound@x.io";
		await deps.db
			.insert(ssoAllowedEmails)
			.values({ providerId: id, email, createdAt: T0 });
		await seedBoundUser(deps, id, email);
		await deps.db
			.update(users)
			.set({ passwordHash: "h" })
			.where(eq(users.username, email));
		expect(await accessOf(deps, email)).toEqual({
			sessions: 1,
			tokens: [null],
		});
		const res = await api.request("DELETE", `/sso-providers/${id}`);
		expect(res.status).toBe(204);
		expect(await accessOf(deps, email)).toEqual({ sessions: 0, tokens: [T0] });
		const [user] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(user?.ssoProviderId).toBeNull();
		expect(
			await deps.db
				.select()
				.from(ssoAllowedEmails)
				.where(eq(ssoAllowedEmails.providerId, id)),
		).toEqual([]);
	});

	it("returns 404 for unknown ids on every route", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const missing = "ssp_00000000000000000000000000";
		expect(
			(await api.request("GET", `/sso-providers/${missing}/emails`)).status,
		).toBe(404);
		expect(
			(await api.request("PATCH", `/sso-providers/${missing}`, { name: "x" }))
				.status,
		).toBe(404);
		expect(
			(await api.request("DELETE", `/sso-providers/${missing}`)).status,
		).toBe(404);
		expect(
			(
				await api.request("PUT", `/sso-providers/${missing}/emails`, {
					emails: [],
				})
			).status,
		).toBe(404);
	});
});

describe("sso allowlist", () => {
	it("revokes removed users and does not resurrect on re-add", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		await deps.db.insert(users).values({
			username: "admin@x.io",
			role: "admin",
			passwordHash: "h",
			createdAt: T0,
			updatedAt: T0,
		});
		const { id } = await seedProvider(deps, {
			name: "P",
			issuer: "https://p.example.com",
		});
		const a = "a@x.io";
		const b = "b@x.io";
		await api.request("PUT", `/sso-providers/${id}/emails`, { emails: [a, b] });
		const { sessionHash: hB } = await seedBoundUser(deps, id, b);
		await seedBoundUser(deps, id, a);
		expect(await accessOf(deps, b)).toEqual({ sessions: 1, tokens: [null] });
		const put = await api.request("PUT", `/sso-providers/${id}/emails`, {
			emails: [a],
		});
		expect(put.status).toBe(200);
		expect(await accessOf(deps, b)).toEqual({ sessions: 0, tokens: [T0] });
		expect(await accessOf(deps, a)).toEqual({ sessions: 1, tokens: [null] });
		const readd = await api.request("PUT", `/sso-providers/${id}/emails`, {
			emails: [a, b],
		});
		expect(readd.status).toBe(200);
		expect(await accessOf(deps, b)).toEqual({ sessions: 0, tokens: [T0] });
		expect(await findSessionActor(deps.db, hB, T0)).toBeUndefined();
		expect(await findTokenActor(deps.db, `hash-${b}`, T0)).toBeUndefined();
	});

	it("answers 409 conflict when a concurrent PUT inserts the same email first", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const { id } = await seedProvider(deps, {
			name: "P",
			issuer: "https://p.example.com",
		});
		const before = (await auditRows(deps, id)).length;
		beforeNextBatch(deps, () =>
			deps.db
				.insert(ssoAllowedEmails)
				.values({ providerId: id, email: "race@x.io", createdAt: T0 }),
		);
		const res = await api.request("PUT", `/sso-providers/${id}/emails`, {
			emails: ["race@x.io", "other@x.io"],
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "conflict" });
		const list = (await (
			await api.request("GET", `/sso-providers/${id}/emails`)
		).json()) as { emails: string[] };
		expect(list.emails).toEqual(["race@x.io"]);
		expect((await auditRows(deps, id)).length).toBe(before);
	});

	it("rejects an invalid line with 400 and writes nothing", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const { id } = await seedProvider(deps, {
			name: "P",
			issuer: "https://p.example.com",
		});
		await api.request("PUT", `/sso-providers/${id}/emails`, {
			emails: ["a@x.io"],
		});
		const res = await api.request("PUT", `/sso-providers/${id}/emails`, {
			emails: ["a@x.io", "not-an-email"],
		});
		expect(res.status).toBe(400);
		expect(((await res.json()) as { invalid: string[] }).invalid).toEqual([
			"not-an-email",
		]);
		const list = (await (
			await api.request("GET", `/sso-providers/${id}/emails`)
		).json()) as { emails: string[] };
		expect(list.emails).toEqual(["a@x.io"]);
	});

	it("writes no audit row for an identical list", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const { id } = await seedProvider(deps, {
			name: "P",
			issuer: "https://p.example.com",
		});
		await api.request("PUT", `/sso-providers/${id}/emails`, {
			emails: ["a@x.io"],
		});
		const before = (await auditRows(deps, id)).length;
		const res = await api.request("PUT", `/sso-providers/${id}/emails`, {
			emails: ["a@x.io"],
		});
		expect(res.status).toBe(200);
		expect((await auditRows(deps, id)).length).toBe(before);
	});

	it("accepts 1000 emails and rejects 1001", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const { id } = await seedProvider(deps, {
			name: "P",
			issuer: "https://p.example.com",
		});
		const thousand = Array.from({ length: 1000 }, (_, i) => `u${i}@x.io`);
		const ok = await api.request("PUT", `/sso-providers/${id}/emails`, {
			emails: thousand,
		});
		expect(ok.status).toBe(200);
		const tooMany = Array.from({ length: 1001 }, (_, i) => `u${i}@x.io`);
		const bad = await api.request("PUT", `/sso-providers/${id}/emails`, {
			emails: tooMany,
		});
		expect(bad.status).toBe(400);
	});

	it("ignores a no-change patch without audit or revocation", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const { id } = await seedProvider(deps, {
			name: "P",
			issuer: "https://p.example.com",
		});
		const email = "bound@x.io";
		await deps.db
			.insert(ssoAllowedEmails)
			.values({ providerId: id, email, createdAt: T0 });
		const { sessionHash } = await seedBoundUser(deps, id, email);
		const before = (await auditRows(deps, id)).length;
		const res = await api.request("PATCH", `/sso-providers/${id}`, {
			enabled: true,
			name: "P",
		});
		expect(res.status).toBe(200);
		expect(await findSessionActor(deps.db, sessionHash, T0)).toBeDefined();
		expect((await auditRows(deps, id)).length).toBe(before);
	});

	it("keeps a password viewer valid after an unrelated disable", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		await deps.db.insert(users).values({
			username: "admin@x.io",
			role: "admin",
			passwordHash: "h",
			createdAt: T0,
			updatedAt: T0,
		});
		const viewerEmail = "viewer@x.io";
		await deps.db.insert(users).values({
			username: viewerEmail,
			role: "viewer",
			passwordHash: "h",
			createdAt: T0,
			updatedAt: T0,
		});
		const hV = "h-viewer";
		await insertSessionStmt(deps.db, {
			idHash: hV,
			username: viewerEmail,
			now: T0,
		});
		const { id } = await seedProvider(deps, {
			name: "P",
			issuer: "https://p.example.com",
		});
		const email = "sso@x.io";
		await deps.db
			.insert(ssoAllowedEmails)
			.values({ providerId: id, email, createdAt: T0 });
		await seedBoundUser(deps, id, email);
		const res = await api.request("PATCH", `/sso-providers/${id}`, {
			enabled: false,
		});
		expect(res.status).toBe(200);
		expect(await findSessionActor(deps.db, hV, T0)).toBeDefined();
	});
});

describe("sso providers edge cases", () => {
	it("lists providers for an admin", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		await seedProvider(deps, { name: "L1", issuer: "https://l1.example.com" });
		await seedProvider(deps, { name: "L2", issuer: "https://l2.example.com" });
		const res = await api.request("GET", "/sso-providers");
		expect(res.status).toBe(200);
		const body = (await res.json()) as { data: { name: string }[] };
		expect(body.data.length).toBeGreaterThanOrEqual(2);
	});

	it("rejects invalid bodies with 400", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		expect(
			(await api.request("POST", "/sso-providers", { name: "" })).status,
		).toBe(400);
		const { id } = await seedProvider(deps, {
			name: "E1",
			issuer: "https://e1.example.com",
		});
		expect(
			(await api.request("PATCH", `/sso-providers/${id}`, {})).status,
		).toBe(400);
		expect(
			(
				await api.request("PUT", `/sso-providers/${id}/emails`, {
					emails: "nope",
				})
			).status,
		).toBe(400);
		expect(
			(
				await api.request("DELETE", `/sso-providers/${id}`, {
					reason: 123,
				} as unknown as Record<string, unknown>)
			).status,
		).toBe(400);
	});

	it("updates client_id and secret, and ignores an unchanged secret", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const { id, secret } = await seedProvider(deps, {
			name: "S1",
			issuer: "https://s1.example.com",
		});
		const cid = await api.request("PATCH", `/sso-providers/${id}`, {
			client_id: "new-cid",
		});
		expect(cid.status).toBe(200);
		const same = await api.request("PATCH", `/sso-providers/${id}`, {
			client_secret: secret,
		});
		expect(same.status).toBe(200);
		const before = (await auditRows(deps, id)).length;
		const again = await api.request("PATCH", `/sso-providers/${id}`, {
			client_secret: secret,
		});
		expect(again.status).toBe(200);
		expect((await auditRows(deps, id)).length).toBe(before);
		const changed = await api.request("PATCH", `/sso-providers/${id}`, {
			client_secret: "brand-new-secret-123",
		});
		expect(changed.status).toBe(200);
		const { loadEnabledProviderResult } = await import(
			"../../../src/core/sso-providers"
		);
		await expect(
			loadEnabledProviderResult(deps.db, deps.env, id),
		).resolves.toMatchObject({
			kind: "ok",
			config: { clientSecret: "brand-new-secret-123" },
		});
	});

	it("rejects a duplicate name on patch with 409", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		await seedProvider(deps, {
			name: "DupA",
			issuer: "https://dupa.example.com",
		});
		const b = await seedProvider(deps, {
			name: "DupB",
			issuer: "https://dupb.example.com",
		});
		const res = await api.request("PATCH", `/sso-providers/${b.id}`, {
			name: "DupA",
		});
		expect(res.status).toBe(409);
	});

	it("enables a disabled provider", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const { id } = await seedProvider(deps, {
			name: "En",
			issuer: "https://en.example.com",
			enabled: false,
		});
		const res = await api.request("PATCH", `/sso-providers/${id}`, {
			enabled: true,
		});
		expect(res.status).toBe(200);
		expect(((await res.json()) as { enabled: boolean }).enabled).toBe(true);
	});

	it("accepts the same issuer on patch", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const { id } = await seedProvider(deps, {
			name: "Is",
			issuer: "https://is.example.com",
		});
		const res = await api.request("PATCH", `/sso-providers/${id}`, {
			issuer: "https://is.example.com",
			name: "Is2",
		});
		expect(res.status).toBe(200);
	});

	it("refuses an allowlist change that would remove the last admin", async () => {
		const deps = testDeps({ now: () => T0 });
		const soloEmail = "solo-last@x.io";
		const { id } = await seedProvider(deps, {
			name: "Last",
			issuer: "https://last.example.com",
		});
		await deps.db
			.insert(ssoAllowedEmails)
			.values({ providerId: id, email: soloEmail, createdAt: T0 });
		await deps.db.insert(users).values({
			username: soloEmail,
			role: "admin",
			passwordHash: null,
			ssoProviderId: id,
			ssoSubject: "sub-1",
			ssoEmail: soloEmail,
			createdAt: T0,
			updatedAt: T0,
		});
		const token = randomToken();
		await insertSessionStmt(deps.db, {
			idHash: await sha256Hex(token),
			username: soloEmail,
			now: T0,
		});
		const app = createApp({ createDeps: () => deps });
		const res = await app.request(
			`https://hookflare.example.com/api/admin/v1/sso-providers/${id}/emails`,
			{
				method: "PUT",
				headers: {
					cookie: `hookflare_session=${token}`,
					origin: "https://hookflare.example.com",
					"content-type": "application/json",
				},
				body: JSON.stringify({ emails: [] }),
			},
			deps.env,
		);
		expect(res.status).toBe(409);
	});

	it("returns 500 when batches fail", async () => {
		const base = testDeps({ now: () => T0 });
		const admin = await adminApp(base, { role: "admin" });
		const bad = faultyDeps(base, {
			d1: [{ match: /insert into "sso_providers"/i }],
		});
		const badApi = await adminApp(bad, { username: admin.username });
		expect(
			(
				await badApi.request("POST", "/sso-providers", {
					name: "F",
					issuer: "https://f.example.com",
					client_id: "c",
					client_secret: "s",
				})
			).status,
		).toBe(500);
		const { id } = await seedProvider(base, {
			name: "Fp",
			issuer: "https://fp.example.com",
		});
		const badPatch = faultyDeps(base, {
			d1: [{ match: /update "sso_providers"/i }],
		});
		const badPatchApi = await adminApp(badPatch, { username: admin.username });
		expect(
			(
				await badPatchApi.request("PATCH", `/sso-providers/${id}`, {
					name: "Fp2",
				})
			).status,
		).toBe(500);
		const badDel = faultyDeps(base, {
			d1: [{ match: /delete from "sso_providers"/i }],
		});
		const badDelApi = await adminApp(badDel, { username: admin.username });
		expect(
			(await badDelApi.request("DELETE", `/sso-providers/${id}`)).status,
		).toBe(500);
		const badPut = faultyDeps(base, {
			d1: [{ match: /insert into "sso_allowed_emails"/i }],
		});
		const badPutApi = await adminApp(badPut, { username: admin.username });
		expect(
			(
				await badPutApi.request("PUT", `/sso-providers/${id}/emails`, {
					emails: ["a@x.io"],
				})
			).status,
		).toBe(500);
	});
});

describe("sso providers without a usable SECRETS_KEY", () => {
	const keyless = () =>
		testDeps({ now: () => T0, env: { ...testEnv(), SECRETS_KEY: "" } });

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("returns 503 secrets_key_unavailable on create", async () => {
		const deps = keyless();
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("POST", "/sso-providers", {
			name: "Acme",
			issuer: "https://acme.example.com",
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
		});
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: "secrets_key_unavailable" });
		expect(await deps.db.select().from(ssoProviders).all()).toHaveLength(0);
	});

	it("returns 503 secrets_key_unavailable when rotating the secret", async () => {
		const { id } = await seedProvider(testDeps({ now: () => T0 }));
		const deps = keyless();
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("PATCH", `/sso-providers/${id}`, {
			client_secret: "a-brand-new-secret",
		});
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: "secrets_key_unavailable" });
	});

	it("still fails with 500 on other encryption errors", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		vi.spyOn(crypto.subtle, "encrypt").mockRejectedValueOnce(
			new Error("encrypt failed"),
		);
		const res = await api.request("POST", "/sso-providers", {
			name: "Acme",
			issuer: "https://acme.example.com",
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
		});
		expect(res.status).toBe(500);
	});
});
