import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
	canSignIn,
	canSignInSql,
	provenAdminSql,
} from "../../../src/core/db/credential";
import { isUniqueViolation } from "../../../src/core/db/errors";
import { users } from "../../../src/core/db/schema";
import { testDeps } from "../../helpers/deps";

const T0 = 1_800_000_000_000;

function uid(prefix: string): string {
	return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

function email(prefix: string): string {
	return `${prefix}-${crypto.randomUUID().slice(0, 8)}@x.io`;
}

async function expectUniqueViolation(promise: Promise<unknown>): Promise<void> {
	try {
		await promise;
	} catch (err) {
		expect(isUniqueViolation(err)).toBe(true);
		return;
	}
	throw new Error("expected a unique constraint violation");
}

describe("canSignIn", () => {
	it("is true for password-only, SSO-only, and both; false for neither", () => {
		expect(canSignIn({ passwordHash: "hash", ssoEmail: null })).toBe(true);
		expect(canSignIn({ passwordHash: null, ssoEmail: "a@x.io" })).toBe(true);
		expect(canSignIn({ passwordHash: "hash", ssoEmail: "a@x.io" })).toBe(true);
		expect(canSignIn({ passwordHash: null, ssoEmail: null })).toBe(false);
	});

	it("matches the SQL predicate over real rows", async () => {
		const deps = testDeps({ now: () => T0 });
		const ssoOnlyEmail = email("sso");
		const bothEmail = email("both");
		const rows = [
			{ username: uid("pw"), passwordHash: "h", ssoEmail: null },
			{ username: uid("sso"), passwordHash: null, ssoEmail: ssoOnlyEmail },
			{ username: uid("both"), passwordHash: "h", ssoEmail: bothEmail },
			{ username: uid("neither"), passwordHash: null, ssoEmail: null },
		];
		for (const r of rows) {
			await deps.db.insert(users).values({
				username: r.username,
				role: "viewer",
				passwordHash: r.passwordHash,
				ssoEmail: r.ssoEmail,
				createdAt: T0,
				updatedAt: T0,
			});
		}
		for (const r of rows) {
			const found = await deps.db
				.select({ username: users.username })
				.from(users)
				.where(eq(users.username, r.username));
			expect(found).toHaveLength(1);
		}
		const signable = await deps.db
			.select({ username: users.username })
			.from(users)
			.where(canSignInSql);
		const names = signable.map((s) => s.username);
		expect(names).toEqual(
			expect.arrayContaining(rows.slice(0, 3).map((r) => r.username)),
		);
		expect(names).not.toContain(rows[3].username);
	});

	it("rejects a second user with the same sso_email but allows two nulls", async () => {
		const deps = testDeps({ now: () => T0 });
		const dup = email("dup");
		const a = uid("uq-a");
		const b = uid("uq-b");
		const c = uid("uq-c");
		await deps.db.insert(users).values({
			username: a,
			role: "viewer",
			createdAt: T0,
			updatedAt: T0,
			ssoEmail: dup,
		});
		await expectUniqueViolation(
			deps.db.insert(users).values({
				username: b,
				role: "viewer",
				createdAt: T0,
				updatedAt: T0,
				ssoEmail: dup,
			}),
		);
		await deps.db.insert(users).values({
			username: `${c}-1`,
			role: "viewer",
			createdAt: T0,
			updatedAt: T0,
			ssoEmail: null,
		});
		await deps.db.insert(users).values({
			username: `${c}-2`,
			role: "viewer",
			createdAt: T0,
			updatedAt: T0,
			ssoEmail: null,
		});
	});

	it("rejects a second bound identity with the same issuer and subject", async () => {
		const deps = testDeps({ now: () => T0 });
		const subject = `sub-${crypto.randomUUID().slice(0, 8)}`;
		const a = uid("id-a");
		const b = uid("id-b");
		await deps.db.insert(users).values({
			username: a,
			role: "viewer",
			createdAt: T0,
			updatedAt: T0,
			ssoEmail: email("one"),
			ssoIssuer: "https://idp.example.com",
			ssoSubject: subject,
		});
		await expectUniqueViolation(
			deps.db.insert(users).values({
				username: b,
				role: "viewer",
				createdAt: T0,
				updatedAt: T0,
				ssoEmail: email("two"),
				ssoIssuer: "https://idp.example.com",
				ssoSubject: subject,
			}),
		);
	});

	it("proves only enabled password or bound-SSO admins", async () => {
		const deps = testDeps({ now: () => T0 });
		const pwAdmin = uid("pwadmin");
		const unboundSso = uid("unbound");
		const boundSso = uid("bound");
		const neither = uid("neither");
		const disabledPw = uid("disabled");
		await deps.db.insert(users).values({
			username: pwAdmin,
			role: "admin",
			passwordHash: "h",
			createdAt: T0,
			updatedAt: T0,
		});
		await deps.db.insert(users).values({
			username: unboundSso,
			role: "admin",
			ssoEmail: email("u"),
			createdAt: T0,
			updatedAt: T0,
		});
		await deps.db.insert(users).values({
			username: boundSso,
			role: "admin",
			ssoEmail: email("b"),
			ssoIssuer: "https://idp.example.com",
			ssoSubject: `sub-${crypto.randomUUID().slice(0, 8)}`,
			createdAt: T0,
			updatedAt: T0,
		});
		await deps.db.insert(users).values({
			username: neither,
			role: "admin",
			createdAt: T0,
			updatedAt: T0,
		});
		await deps.db.insert(users).values({
			username: disabledPw,
			role: "admin",
			passwordHash: "h",
			disabledAt: T0,
			createdAt: T0,
			updatedAt: T0,
		});
		const proven = await deps.db
			.select({ username: users.username })
			.from(users)
			.where(provenAdminSql);
		const names = proven.map((r) => r.username);
		expect(names).toEqual(expect.arrayContaining([pwAdmin, boundSso]));
		expect(names).not.toContain(unboundSso);
		expect(names).not.toContain(neither);
		expect(names).not.toContain(disabledPw);
	});
});
