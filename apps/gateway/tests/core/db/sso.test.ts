import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
	auditLogs,
	sessions,
	ssoAllowedEmails,
	ssoProviders,
	users,
} from "../../../src/core/db/schema";
import {
	bindSsoStmt,
	changeSsoEmailStatements,
	insertSsoSessionStmt,
	linkSsoStatements,
	provisionViewerStatements,
	refreshSsoEmailStmt,
	resolveSsoUser,
} from "../../../src/core/db/sso";
import { newId } from "../../../src/core/ids";
import type { Deps } from "../../../src/deps";
import { testDeps } from "../../helpers/deps";

const T0 = 1_800_000_000_000;

beforeEach(async () => {
	const { db } = testDeps();
	await db.delete(sessions);
	await db.delete(users);
	await db.delete(ssoAllowedEmails);
	await db.delete(ssoProviders);
});

function uid(prefix: string): string {
	return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

async function seedProvider(
	deps: Deps,
	overrides: Record<string, unknown> = {},
) {
	const id = newId("ssp", T0);
	await deps.db.insert(ssoProviders).values({
		id,
		name: `P-${id.slice(-4)}`,
		issuer: `https://idp-${id.slice(-4)}.example.com`,
		clientId: "cid",
		clientSecretEnc: "enc",
		clientSecretFingerprint: "fp",
		enabled: true,
		createdAt: T0,
		updatedAt: T0,
		...overrides,
	});
	return id;
}

async function seedUser(
	deps: Deps,
	username: string,
	overrides: Partial<typeof users.$inferInsert> = {},
) {
	await deps.db.insert(users).values({
		username,
		role: "viewer",
		createdAt: T0,
		updatedAt: T0,
		...overrides,
	});
}

describe("resolveSsoUser", () => {
	it("matches a bound user by provider and subject", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps);
		const username = uid("bound");
		await seedUser(deps, username, {
			ssoProviderId: pid,
			ssoSubject: "sub-1",
			ssoEmail: "a@x.io",
		});
		const found = await resolveSsoUser(deps.db, {
			providerId: pid,
			subject: "sub-1",
			email: "other@x.io",
		});
		expect(found.kind).toBe("bound");
		if (found.kind === "bound") expect(found.user.username).toBe(username);
	});

	it("returns linkable for an unbound username", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps);
		const username = "linkable@x.io";
		await seedUser(deps, username, { passwordHash: "h" });
		const found = await resolveSsoUser(deps.db, {
			providerId: pid,
			subject: "sub-9",
			email: username,
		});
		expect(found.kind).toBe("linkable");
	});

	it("returns conflict when the username is bound elsewhere", async () => {
		const deps = testDeps({ now: () => T0 });
		const a = await seedProvider(deps);
		const b = await seedProvider(deps);
		await seedUser(deps, "one@x.io", {
			ssoProviderId: a,
			ssoSubject: "sub-1",
			ssoEmail: "one@x.io",
		});
		expect(
			(
				await resolveSsoUser(deps.db, {
					providerId: b,
					subject: "sub-other",
					email: "one@x.io",
				})
			).kind,
		).toBe("conflict");
	});

	it("returns none when nothing matches", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps);
		expect(
			(
				await resolveSsoUser(deps.db, {
					providerId: pid,
					subject: "sub-x",
					email: "nobody@x.io",
				})
			).kind,
		).toBe("none");
	});
});

describe("bindSsoStmt", () => {
	it("binds an unbound user and refuses a second bind", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps);
		const username = "b@x.io";
		await seedUser(deps, username, { passwordHash: "h" });
		const [first] = await deps.db.batch([
			bindSsoStmt(deps.db, {
				username,
				providerId: pid,
				subject: "sub-1",
				email: "b@x.io",
				now: T0,
			}),
		]);
		expect(first).toHaveLength(1);
		const [second] = await deps.db.batch([
			bindSsoStmt(deps.db, {
				username,
				providerId: pid,
				subject: "sub-2",
				email: "b@x.io",
				now: T0,
			}),
		]);
		expect(second).toEqual([]);
	});
});

describe("refreshSsoEmailStmt", () => {
	it("updates the binding email", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps);
		const username = uid("r");
		await seedUser(deps, username, {
			ssoProviderId: pid,
			ssoSubject: "sub-1",
			ssoEmail: "old@x.io",
		});
		await deps.db.batch([
			refreshSsoEmailStmt(deps.db, {
				username,
				email: "new@x.io",
				now: T0,
			}),
		]);
		const [row] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, username));
		expect(row?.ssoEmail).toBe("new@x.io");
	});
});

describe("linkSsoStatements", () => {
	it("audits the first link only", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps);
		const username = `${uid("l")}@x.io`;
		await seedUser(deps, username, { passwordHash: "h" });
		const link = (subject: string) =>
			deps.db.batch([
				...linkSsoStatements(deps.db, {
					username,
					providerId: pid,
					subject,
					email: username,
					now: T0,
				}),
			]);
		const [first] = await link("sub-1");
		expect(first).toHaveLength(1);
		const [second] = await link("sub-2");
		expect(second).toEqual([]);
		const audits = await deps.db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.resourceId, username));
		expect(audits.map((a) => a.action)).toEqual(["user.sso_linked"]);
	});
});

describe("changeSsoEmailStatements", () => {
	it("updates the binding email and audits the change", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps);
		const username = uid("c");
		await seedUser(deps, username, {
			ssoProviderId: pid,
			ssoSubject: "sub-1",
			ssoEmail: "old@x.io",
		});
		await deps.db.batch([
			...changeSsoEmailStatements(deps.db, {
				username,
				providerId: pid,
				from: "old@x.io",
				to: "new@x.io",
				now: T0,
			}),
		]);
		const [row] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, username));
		expect(row?.ssoEmail).toBe("new@x.io");
		const audits = await deps.db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.resourceId, username));
		expect(audits).toHaveLength(1);
		expect(audits[0]?.action).toBe("user.sso_email_changed");
		expect(audits[0]?.diffJson).toEqual({
			provider_id: pid,
			from: "old@x.io",
			to: "new@x.io",
		});
	});
});

describe("insertSsoSessionStmt", () => {
	it("inserts while the user is enabled, bound, and allowlisted", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps);
		await deps.db.insert(ssoAllowedEmails).values({
			providerId: pid,
			email: "s@x.io",
			createdAt: T0,
		});
		const username = "s@x.io";
		await seedUser(deps, username, {
			ssoProviderId: pid,
			ssoSubject: "sub-1",
			ssoEmail: "s@x.io",
		});
		const [inserted] = await deps.db.batch([
			insertSsoSessionStmt(deps.db, {
				idHash: "h1",
				username,
				providerId: pid,
				subject: "sub-1",
				now: T0,
			}),
		]);
		expect(inserted.meta.changes).toBe(1);
	});

	it("inserts nothing when the allowlist row is gone", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps);
		const username = "gone@x.io";
		await seedUser(deps, username, {
			ssoProviderId: pid,
			ssoSubject: "sub-1",
			ssoEmail: "gone@x.io",
		});
		const [missed] = await deps.db.batch([
			insertSsoSessionStmt(deps.db, {
				idHash: "h2",
				username,
				providerId: pid,
				subject: "sub-1",
				now: T0,
			}),
		]);
		expect(missed.meta.changes).toBe(0);
	});
});

describe("insertSsoSessionStmt guards", () => {
	it("inserts nothing for a disabled user or a changed binding", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps);
		const disabled = "dis@x.io";
		const rebound = "reb@x.io";
		await deps.db.insert(ssoAllowedEmails).values([
			{ providerId: pid, email: disabled, createdAt: T0 },
			{ providerId: pid, email: rebound, createdAt: T0 },
		]);
		await seedUser(deps, disabled, {
			ssoProviderId: pid,
			ssoSubject: "sub-d",
			ssoEmail: disabled,
			disabledAt: T0,
		});
		await seedUser(deps, rebound, {
			ssoProviderId: pid,
			ssoSubject: "sub-r",
			ssoEmail: rebound,
		});
		for (const [username, subject] of [
			[disabled, "sub-d"],
			[rebound, "sub-other"],
		] as const) {
			const [missed] = await deps.db.batch([
				insertSsoSessionStmt(deps.db, {
					idHash: `h-${username}`,
					username,
					providerId: pid,
					subject,
					now: T0,
				}),
			]);
			expect(missed.meta.changes).toBe(0);
		}
		expect(await deps.db.select().from(sessions)).toEqual([]);
	});
});

describe("provisionViewerStatements", () => {
	it("creates a bound viewer with audit and session in one batch", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps);
		const email = `${uid("jit")}@x.io`;
		const results = await deps.db.batch(
			provisionViewerStatements(deps.db, {
				email,
				providerId: pid,
				subject: "sub-jit",
				now: T0,
				idHash: "h-jit",
			}),
		);
		expect(results[0].meta.changes).toBe(1);
		const [user] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(user).toMatchObject({
			role: "viewer",
			passwordHash: null,
			ssoProviderId: pid,
			ssoSubject: "sub-jit",
		});
		const audits = await deps.db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.resourceId, email));
		expect(audits).toHaveLength(1);
		expect(audits[0]).toMatchObject({ action: "user.onboarded" });
		expect(audits[0].diffJson).toMatchObject({
			role: "viewer",
			via: "sso",
			provider_id: pid,
		});
	});

	it("writes nothing (no user, no audit, no session) when the username already exists", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps);
		const email = `${uid("taken")}@x.io`;
		await seedUser(deps, email, { role: "viewer", passwordHash: "h" });
		const before = await deps.db.select().from(auditLogs);
		const results = await deps.db.batch(
			provisionViewerStatements(deps.db, {
				email,
				providerId: pid,
				subject: "sub-jit",
				now: T0,
				idHash: "h-jit",
			}),
		);
		expect(results[0].meta.changes).toBe(0);
		expect(await deps.db.select().from(auditLogs)).toEqual(before);
		expect(
			await deps.db.select().from(sessions).where(eq(sessions.username, email)),
		).toEqual([]);
		const [user] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, email));
		expect(user).toMatchObject({
			role: "viewer",
			passwordHash: "h",
			ssoProviderId: null,
			ssoSubject: null,
		});
	});

	it("writes nothing when the provider subject is already bound to another username", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps);
		const holder = `${uid("holder")}@x.io`;
		await seedUser(deps, holder, {
			ssoProviderId: pid,
			ssoSubject: "sub-shared",
			ssoEmail: holder,
		});
		const email = `${uid("fresh")}@x.io`;
		const before = await deps.db.select().from(auditLogs);
		const results = await deps.db.batch(
			provisionViewerStatements(deps.db, {
				email,
				providerId: pid,
				subject: "sub-shared",
				now: T0,
				idHash: "h-shared",
			}),
		);
		expect(results[0].meta.changes).toBe(0);
		expect(await deps.db.select().from(auditLogs)).toEqual(before);
		expect(
			await deps.db.select().from(users).where(eq(users.username, email)),
		).toEqual([]);
		expect(await deps.db.select().from(sessions)).toEqual([]);
	});
});
