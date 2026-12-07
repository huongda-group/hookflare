import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { auditLogs, sessions, users } from "../../../src/core/db/schema";
import {
	bindSsoSubjectStmt,
	insertSsoSessionStmt,
	jitAdminStatements,
	resolveSsoUser,
} from "../../../src/core/db/sso";
import type { Deps } from "../../../src/deps";
import { testDeps } from "../../helpers/deps";

const T0 = 1_800_000_000_000;
const ISSUER = "https://idp.example.com";

beforeEach(async () => {
	const { db } = testDeps();
	await db.delete(sessions);
	await db.delete(users);
});

function uid(prefix: string): string {
	return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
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
	it("matches a bound user by issuer and subject even after an email change", async () => {
		const deps = testDeps({ now: () => T0 });
		const username = uid("bound");
		await seedUser(deps, username, {
			role: "admin",
			ssoEmail: "new@x.io",
			ssoIssuer: ISSUER,
			ssoSubject: "sub-1",
		});
		const found = await resolveSsoUser(deps.db, {
			issuer: ISSUER,
			subject: "sub-1",
			email: "old@x.io",
		});
		expect(found.kind).toBe("bound");
		if (found.kind === "bound") expect(found.user.username).toBe(username);
	});

	it("returns bindable for an unbound sso_email", async () => {
		const deps = testDeps({ now: () => T0 });
		const username = uid("bindable");
		await seedUser(deps, username, { ssoEmail: "user@x.io" });
		const found = await resolveSsoUser(deps.db, {
			issuer: ISSUER,
			subject: "sub-9",
			email: "user@x.io",
		});
		expect(found.kind).toBe("bindable");
		if (found.kind === "bindable") expect(found.user.username).toBe(username);
	});

	it("returns conflict for another subject or another issuer", async () => {
		const deps = testDeps({ now: () => T0 });
		await seedUser(deps, uid("c1"), {
			ssoEmail: "one@x.io",
			ssoIssuer: ISSUER,
			ssoSubject: "sub-1",
		});
		await seedUser(deps, uid("c2"), {
			ssoEmail: "two@x.io",
			ssoIssuer: ISSUER,
			ssoSubject: "sub-2",
		});
		expect(
			(
				await resolveSsoUser(deps.db, {
					issuer: ISSUER,
					subject: "sub-other",
					email: "one@x.io",
				})
			).kind,
		).toBe("conflict");
		expect(
			(
				await resolveSsoUser(deps.db, {
					issuer: "https://other.example.com",
					subject: "sub-2",
					email: "two@x.io",
				})
			).kind,
		).toBe("conflict");
	});

	it("returns none when nothing matches", async () => {
		const deps = testDeps({ now: () => T0 });
		expect(
			(
				await resolveSsoUser(deps.db, {
					issuer: ISSUER,
					subject: "sub-x",
					email: "nobody@x.io",
				})
			).kind,
		).toBe("none");
	});
});

describe("bindSsoSubjectStmt", () => {
	it("binds an unbound email and refuses a second bind", async () => {
		const deps = testDeps({ now: () => T0 });
		const username = uid("bind");
		await seedUser(deps, username, { ssoEmail: "b@x.io" });
		const [first] = await deps.db.batch([
			bindSsoSubjectStmt(deps.db, {
				username,
				email: "b@x.io",
				issuer: ISSUER,
				subject: "sub-1",
				now: T0,
			}),
		]);
		expect(first).toHaveLength(1);
		const [second] = await deps.db.batch([
			bindSsoSubjectStmt(deps.db, {
				username,
				email: "b@x.io",
				issuer: ISSUER,
				subject: "sub-2",
				now: T0,
			}),
		]);
		expect(second).toEqual([]);
		const row = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, username))
			.get();
		expect(row?.ssoSubject).toBe("sub-1");
	});

	it("changes nothing when the email no longer matches", async () => {
		const deps = testDeps({ now: () => T0 });
		const username = uid("stale");
		await seedUser(deps, username, { ssoEmail: "old@x.io" });
		const [rows] = await deps.db.batch([
			bindSsoSubjectStmt(deps.db, {
				username,
				email: "new@x.io",
				issuer: ISSUER,
				subject: "sub-1",
				now: T0,
			}),
		]);
		expect(rows).toEqual([]);
	});
});

describe("insertSsoSessionStmt", () => {
	it("inserts while the user is enabled and bound", async () => {
		const deps = testDeps({ now: () => T0 });
		const username = uid("sess");
		await seedUser(deps, username, {
			ssoEmail: "s@x.io",
			ssoIssuer: ISSUER,
			ssoSubject: "sub-1",
		});
		const [inserted] = await deps.db.batch([
			insertSsoSessionStmt(deps.db, {
				idHash: "h1",
				username,
				issuer: ISSUER,
				subject: "sub-1",
				now: T0,
			}),
		]);
		expect(inserted.meta.changes).toBe(1);
		expect(
			await deps.db
				.select()
				.from(sessions)
				.where(eq(sessions.username, username)),
		).toHaveLength(1);
	});

	it("inserts nothing for a disabled user or a changed binding", async () => {
		const deps = testDeps({ now: () => T0 });
		const disabled = uid("dis");
		const rebound = uid("reb");
		await seedUser(deps, disabled, {
			ssoEmail: "d@x.io",
			ssoIssuer: ISSUER,
			ssoSubject: "sub-d",
			disabledAt: T0,
		});
		await seedUser(deps, rebound, {
			ssoEmail: "r@x.io",
			ssoIssuer: ISSUER,
			ssoSubject: "sub-r",
		});
		for (const [username, subject] of [
			[disabled, "sub-d"],
			[rebound, "sub-other"],
		] as const) {
			const [missed] = await deps.db.batch([
				insertSsoSessionStmt(deps.db, {
					idHash: `h-${username}`,
					username,
					issuer: ISSUER,
					subject,
					now: T0,
				}),
			]);
			expect(missed.meta.changes).toBe(0);
		}
		expect(await deps.db.select().from(sessions)).toEqual([]);
	});
});

describe("jitAdminStatements", () => {
	it("creates a bound admin with audit and session in one batch", async () => {
		const deps = testDeps({ now: () => T0 });
		const email = `${uid("jit")}@x.io`;
		const results = await deps.db.batch(
			jitAdminStatements(deps.db, {
				email,
				issuer: ISSUER,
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
			role: "admin",
			passwordHash: null,
			ssoEmail: email,
			ssoIssuer: ISSUER,
			ssoSubject: "sub-jit",
			disabledAt: null,
		});
		const audits = await deps.db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.resourceId, email));
		expect(audits).toHaveLength(1);
		expect(audits[0]).toMatchObject({ action: "user.onboarded" });
		expect(audits[0].diffJson).toMatchObject({ role: "admin", via: "sso" });
		expect(
			await deps.db.select().from(sessions).where(eq(sessions.username, email)),
		).toHaveLength(1);
	});

	it("writes nothing when the username already exists", async () => {
		const deps = testDeps({ now: () => T0 });
		const email = `${uid("taken")}@x.io`;
		await seedUser(deps, email, { role: "viewer", passwordHash: "h" });
		const before = await deps.db.select().from(auditLogs);
		const results = await deps.db.batch(
			jitAdminStatements(deps.db, {
				email,
				issuer: ISSUER,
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
		expect(user.role).toBe("viewer");
		expect(user.ssoSubject).toBeNull();
	});
});
