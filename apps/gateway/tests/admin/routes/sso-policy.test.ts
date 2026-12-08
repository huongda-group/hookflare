import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertApiTokenStmt } from "../../../src/core/db/api-tokens";
import {
	apiTokens,
	auditLogs,
	sessions,
	settings,
	ssoAllowedEmails,
	ssoProviders,
	users,
} from "../../../src/core/db/schema";
import { insertSessionStmt } from "../../../src/core/db/sessions";
import { newId } from "../../../src/core/ids";
import { sealClientSecret } from "../../../src/core/sso-providers";
import type { Deps } from "../../../src/deps";
import { adminApp, auditRows, seedAdminProject } from "../../helpers/admin";
import { testDeps } from "../../helpers/deps";
import { faultyDeps } from "../../helpers/faults";

const T0 = 1_800_000_000_000;
const POLICY = "/sso-providers/policy";

async function seedSsoUser(
	deps: Deps,
	email: string,
	role: "admin" | "viewer" = "admin",
) {
	const [existing] = await deps.db.select().from(ssoProviders).limit(1);
	let providerId = existing?.id;
	if (!providerId) {
		providerId = newId("ssp", T0);
		const sealed = await sealClientSecret(deps.env, providerId, "secret-value");
		await deps.db.insert(ssoProviders).values({
			id: providerId,
			name: "P",
			issuer: "https://p.example.com",
			clientId: "cid",
			clientSecretEnc: sealed.clientSecretEnc,
			clientSecretFingerprint: sealed.clientSecretFingerprint,
			enabled: true,
			createdAt: T0,
			updatedAt: T0,
		});
	}
	await deps.db
		.insert(ssoAllowedEmails)
		.values({ providerId, email, createdAt: T0 });
	await deps.db.insert(users).values({
		username: email,
		role,
		passwordHash: null,
		ssoProviderId: providerId,
		ssoSubject: `sub-${email}`,
		ssoEmail: email,
		createdAt: T0,
		updatedAt: T0,
	});
	return providerId;
}

async function seedPasswordViewer(deps: Deps, username: string) {
	await deps.db.insert(users).values({
		username,
		role: "viewer",
		passwordHash: "x",
		createdAt: T0,
		updatedAt: T0,
	});
	await insertSessionStmt(deps.db, {
		idHash: `h-${username}`,
		username,
		now: T0,
	});
	await insertApiTokenStmt(deps.db, {
		id: newId("tok", T0),
		tokenHash: `hash-${username}`,
		username,
		name: "t",
		createdAt: T0,
		expiresAt: null,
		lastUsedAt: null,
		revokedAt: null,
	});
}

async function access(deps: Deps, username: string) {
	const s = await deps.db
		.select()
		.from(sessions)
		.where(eq(sessions.username, username));
	const t = await deps.db
		.select()
		.from(apiTokens)
		.where(eq(apiTokens.username, username));
	return { sessions: s.length, tokens: t.map((x) => x.revokedAt) };
}

async function settingRow(deps: Deps) {
	const [row] = await deps.db
		.select()
		.from(settings)
		.where(eq(settings.key, "password_login"));
	return row;
}

async function auditCount(deps: Deps) {
	return (await auditRows(deps, "password_login")).length;
}

beforeEach(async () => {
	const { db } = testDeps();
	await db.delete(sessions);
	await db.delete(apiTokens);
	await db.delete(auditLogs);
	await db.delete(users);
	await db.delete(ssoAllowedEmails);
	await db.delete(ssoProviders);
	await db.delete(settings).where(eq(settings.key, "password_login"));
	await seedAdminProject();
});

afterEach(async () => {
	const { db } = testDeps();
	await db.delete(settings).where(eq(settings.key, "password_login"));
});

describe("sso policy", () => {
	it("forbids viewers and operators", async () => {
		const deps = testDeps({ now: () => T0 });
		for (const role of ["viewer", "operator"] as const) {
			const api = await adminApp(deps, { role });
			expect((await api.request("GET", POLICY)).status).toBe(403);
			expect(
				(
					await api.request("PUT", POLICY, {
						password_login: false,
						version: null,
					})
				).status,
			).toBe(403);
		}
	});

	it("rejects an invalid body", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("PUT", POLICY, { password_login: "no" });
		expect(res.status).toBe(400);
	});

	it("reports defaults", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("GET", POLICY);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			password_login: true,
			updated_at: null,
			sso_admin_ready: false,
			password_only_users: 1,
			requester_keeps_access: false,
		});
	});

	it("reports that an SSO-bound requester keeps access", async () => {
		const deps = testDeps({ now: () => T0 });
		await seedSsoUser(deps, "sso@x.io");
		const ssoApi = await adminApp(deps, {
			role: "admin",
			username: "sso@x.io",
		});
		const res = await ssoApi.request("GET", POLICY);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ requester_keeps_access: true });
	});

	it("reports that a requester bound to a disabled provider loses access", async () => {
		const deps = testDeps({ now: () => T0 });
		const providerId = await seedSsoUser(deps, "sso@x.io");
		const ssoApi = await adminApp(deps, {
			role: "admin",
			username: "sso@x.io",
		});
		await deps.db
			.update(ssoProviders)
			.set({ enabled: false })
			.where(eq(ssoProviders.id, providerId));
		const res = await ssoApi.request("GET", POLICY);
		expect(await res.json()).toMatchObject({ requester_keeps_access: false });
	});

	it("refuses without an SSO admin", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("PUT", POLICY, {
			password_login: false,
			version: null,
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "last_admin" });
		expect(await settingRow(deps)).toBeUndefined();
	});

	it("turns off and revokes password-only access", async () => {
		const deps = testDeps({ now: () => T0 });
		await seedSsoUser(deps, "sso@x.io");
		await seedPasswordViewer(deps, "pw-viewer");
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("PUT", POLICY, {
			password_login: false,
			version: null,
			reason: "go sso",
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			password_login: false,
			updated_at: T0,
			sso_admin_ready: true,
			password_only_users: 2,
			requester_keeps_access: false,
		});
		expect(await access(deps, "pw-viewer")).toEqual({
			sessions: 0,
			tokens: [T0],
		});
		const audit = await auditRows(deps, "password_login");
		expect(audit).toHaveLength(1);
		expect(audit[0]?.reason).toBe("go sso");
		expect(audit[0]?.diffJson).toEqual({
			before: { enabled: true },
			after: { enabled: false },
		});
	});

	it("requester without SSO is signed out", async () => {
		const deps = testDeps({ now: () => T0 });
		await seedSsoUser(deps, "sso@x.io");
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("PUT", POLICY, {
			password_login: false,
			version: null,
		});
		expect(res.status).toBe(200);
		expect((await api.request("GET", "/me")).status).toBe(401);
	});

	it("turning back on revokes nothing", async () => {
		const deps = testDeps({ now: () => T0 });
		await seedSsoUser(deps, "sso@x.io");
		await seedPasswordViewer(deps, "pw-viewer");
		const api = await adminApp(deps, { role: "admin" });
		await api.request("PUT", POLICY, { password_login: false, version: null });
		const ssoApi = await adminApp(deps, {
			role: "admin",
			username: "sso@x.io",
		});
		const res = await ssoApi.request("PUT", POLICY, {
			password_login: true,
			version: T0,
		});
		expect(res.status).toBe(200);
		expect(
			((await res.json()) as { password_login: boolean }).password_login,
		).toBe(true);
		expect(await access(deps, "pw-viewer")).toEqual({
			sessions: 0,
			tokens: [T0],
		});
		expect(await auditCount(deps)).toBe(2);
	});

	it("stale version is a conflict", async () => {
		const deps = testDeps({ now: () => T0 });
		await seedSsoUser(deps, "sso@x.io");
		await seedPasswordViewer(deps, "pw-viewer");
		await deps.db.insert(settings).values({
			key: "password_login",
			valueJson: JSON.stringify({ enabled: true }),
			updatedAt: T0 - 5,
		});
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("PUT", POLICY, {
			password_login: false,
			version: null,
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "conflict" });
		expect(await auditCount(deps)).toBe(0);
		expect((await access(deps, "pw-viewer")).sessions).toBe(1);
	});

	it("unchanged value writes nothing", async () => {
		const deps = testDeps({ now: () => T0 });
		const api = await adminApp(deps, { role: "admin" });
		const res = await api.request("PUT", POLICY, {
			password_login: true,
			version: null,
		});
		expect(res.status).toBe(200);
		expect(
			((await res.json()) as { password_login: boolean }).password_login,
		).toBe(true);
		expect(await auditCount(deps)).toBe(0);
		expect(await settingRow(deps)).toBeUndefined();
	});

	it("provider disable is guarded while SSO-only", async () => {
		const deps = testDeps({ now: () => T0 });
		const providerId = await seedSsoUser(deps, "sso@x.io");
		const api = await adminApp(deps, { role: "admin" });
		await api.request("PUT", POLICY, { password_login: false, version: null });
		const ssoApi = await adminApp(deps, {
			role: "admin",
			username: "sso@x.io",
		});
		const res = await ssoApi.request("PATCH", `/sso-providers/${providerId}`, {
			enabled: false,
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "last_admin" });
	});

	it("rethrows unknown batch errors", async () => {
		const base = testDeps({ now: () => T0 });
		await seedSsoUser(base, "sso@x.io");
		const admin = await adminApp(base, { role: "admin" });
		const bad = faultyDeps(base, {
			d1: [{ match: /insert into "settings"/i }],
		});
		const badApi = await adminApp(bad, { username: admin.username });
		const res = await badApi.request("PUT", POLICY, {
			password_login: false,
			version: null,
		});
		expect(res.status).toBe(500);
	});
});
