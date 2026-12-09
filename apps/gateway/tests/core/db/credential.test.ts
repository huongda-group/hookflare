import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import {
	canSignInSql,
	canUserSignIn,
	lastAdminGuardStmt,
	revokeUsersAccessStmts,
	setupDoneSql,
} from "../../../src/core/db/credential";
import { isLastAdminGuardViolation } from "../../../src/core/db/errors";
import {
	apiTokens,
	sessions,
	settings,
	ssoAllowedEmails,
	ssoProviders,
	users,
} from "../../../src/core/db/schema";
import {
	findSessionActor,
	insertSessionStmt,
} from "../../../src/core/db/sessions";
import { newId } from "../../../src/core/ids";
import {
	PASSWORD_LOGIN_SETTING,
	upsertSetting,
} from "../../../src/core/settings";
import { testDeps } from "../../helpers/deps";

const T0 = 1_800_000_000_000;

function uid(prefix: string): string {
	return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

const PASSWORD_HASH = "pbkdf2-sha256$100000$c2FsdA==$aGFzaA==";

async function seedProvider(
	db: ReturnType<typeof testDeps>["db"],
	overrides: Partial<typeof ssoProviders.$inferInsert> = {},
) {
	const id = overrides.id ?? newId("ssp", T0);
	await db.insert(ssoProviders).values({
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

describe("live sign-in predicate", () => {
	it("requires an enabled provider and a current allowlist row for SSO-only users", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps.db);
		const email = `a-${crypto.randomUUID().slice(0, 8)}@x.io`;
		await deps.db.insert(ssoAllowedEmails).values({
			providerId: pid,
			email,
			createdAt: T0,
		});
		const username = uid("sso");
		await deps.db.insert(users).values({
			username,
			role: "viewer",
			passwordHash: null,
			ssoProviderId: pid,
			ssoSubject: "sub1",
			ssoEmail: email,
			createdAt: T0,
			updatedAt: T0,
		});
		const idHash = uid("h");
		await insertSessionStmt(deps.db, { idHash, username, now: T0 });
		expect(await findSessionActor(deps.db, idHash, T0)).toMatchObject({
			username,
		});

		await deps.db
			.delete(ssoAllowedEmails)
			.where(eq(ssoAllowedEmails.providerId, pid));
		expect(await findSessionActor(deps.db, idHash, T0)).toBeUndefined();

		await deps.db.insert(ssoAllowedEmails).values({
			providerId: pid,
			email,
			createdAt: T0,
		});
		await deps.db
			.update(ssoProviders)
			.set({ enabled: false })
			.where(eq(ssoProviders.id, pid));
		expect(await findSessionActor(deps.db, idHash, T0)).toBeUndefined();

		const pwUser = uid("pw");
		await deps.db.insert(users).values({
			username: pwUser,
			role: "viewer",
			passwordHash: PASSWORD_HASH,
			ssoProviderId: pid,
			ssoSubject: "sub-stale",
			ssoEmail: email,
			createdAt: T0,
			updatedAt: T0,
		});
		const pwHash = uid("h");
		await insertSessionStmt(deps.db, {
			idHash: pwHash,
			username: pwUser,
			now: T0,
		});
		expect(await findSessionActor(deps.db, pwHash, T0)).toMatchObject({
			username: pwUser,
		});
	});

	it("treats a bound user of a disabled provider as setup-done", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps.db, { enabled: false });
		const username = uid("bound");
		await deps.db.insert(users).values({
			username,
			role: "viewer",
			passwordHash: null,
			ssoProviderId: pid,
			ssoSubject: "sub1",
			ssoEmail: `b-${crypto.randomUUID().slice(0, 8)}@x.io`,
			createdAt: T0,
			updatedAt: T0,
		});
		const rows = await deps.db
			.select({ username: users.username })
			.from(users)
			.where(eq(users.username, username));
		expect(rows).toHaveLength(1);
		const done = await deps.db
			.select({ username: users.username })
			.from(users)
			.where(setupDoneSql);
		expect(done.map((r) => r.username)).toContain(username);
		const live = await deps.db
			.select({ username: users.username })
			.from(users)
			.where(canSignInSql);
		expect(live.map((r) => r.username)).not.toContain(username);
		expect(await canUserSignIn(deps.db, username)).toBe(false);
	});

	it("canUserSignIn follows the live predicate", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps.db);
		const email = `c-${crypto.randomUUID().slice(0, 8)}@x.io`;
		await deps.db
			.insert(ssoAllowedEmails)
			.values({ providerId: pid, email, createdAt: T0 });
		const ssoUser = uid("sso");
		const pwUser = uid("pw");
		const bare = uid("bare");
		await deps.db.insert(users).values([
			{
				username: ssoUser,
				role: "viewer",
				passwordHash: null,
				ssoProviderId: pid,
				ssoSubject: "sub-c",
				ssoEmail: email,
				createdAt: T0,
				updatedAt: T0,
			},
			{
				username: pwUser,
				role: "viewer",
				passwordHash: PASSWORD_HASH,
				createdAt: T0,
				updatedAt: T0,
			},
			{
				username: bare,
				role: "viewer",
				passwordHash: null,
				createdAt: T0,
				updatedAt: T0,
			},
		]);
		expect(await canUserSignIn(deps.db, ssoUser)).toBe(true);
		expect(await canUserSignIn(deps.db, pwUser)).toBe(true);
		expect(await canUserSignIn(deps.db, bare)).toBe(false);
		expect(await canUserSignIn(deps.db, uid("ghost"))).toBe(false);
		await deps.db
			.delete(ssoAllowedEmails)
			.where(eq(ssoAllowedEmails.providerId, pid));
		expect(await canUserSignIn(deps.db, ssoUser)).toBe(false);
	});
});

describe("lastAdminGuardStmt", () => {
	it("allows a batch when a proven admin remains and rolls back when none would", async () => {
		const deps = testDeps({ now: () => T0 });
		const admin = uid("admin");
		await deps.db.insert(users).values({
			username: admin,
			role: "admin",
			passwordHash: PASSWORD_HASH,
			createdAt: T0,
			updatedAt: T0,
		});
		await deps.db.batch([lastAdminGuardStmt(deps.db)]);

		const err = await deps.db
			.batch([
				deps.db
					.update(users)
					.set({ disabledAt: T0 })
					.where(eq(users.username, admin)),
				lastAdminGuardStmt(deps.db),
			])
			.then(
				() => null,
				(e) => e as Error,
			);
		expect(err).not.toBeNull();
		expect(isLastAdminGuardViolation(err)).toBe(true);
		const [row] = await deps.db
			.select()
			.from(users)
			.where(eq(users.username, admin));
		expect(row?.disabledAt).toBeNull();
	});

	it("rejects non-guard errors", async () => {
		const deps = testDeps({ now: () => T0 });
		const username = uid("dup");
		await deps.db.insert(users).values({
			username,
			role: "viewer",
			createdAt: T0,
			updatedAt: T0,
		});
		const uniqueErr = await deps.db
			.insert(users)
			.values({ username, role: "viewer", createdAt: T0, updatedAt: T0 })
			.then(
				() => null,
				(e) => e as Error,
			);
		expect(uniqueErr).not.toBeNull();
		expect(isLastAdminGuardViolation(uniqueErr)).toBe(false);
		expect(isLastAdminGuardViolation("nope")).toBe(false);
	});
});

describe("revokeUsersAccessStmts", () => {
	it("revokes only the matched user's sessions and live tokens", async () => {
		const deps = testDeps({ now: () => T0 });
		const a = uid("a");
		const b = uid("b");
		for (const u of [a, b]) {
			await deps.db.insert(users).values({
				username: u,
				role: "viewer",
				passwordHash: PASSWORD_HASH,
				createdAt: T0,
				updatedAt: T0,
			});
		}
		const hA = uid("h");
		const hB = uid("h");
		await insertSessionStmt(deps.db, { idHash: hA, username: a, now: T0 });
		await insertSessionStmt(deps.db, { idHash: hB, username: b, now: T0 });
		const liveA = {
			id: newId("tok", T0),
			tokenHash: uid("hash"),
			username: a,
			name: "live",
			createdAt: T0,
			expiresAt: null,
			lastUsedAt: null,
			revokedAt: null,
		};
		const oldRevokedAt = T0 - 100;
		const revokedA = {
			id: newId("tok", T0),
			tokenHash: uid("hash"),
			username: a,
			name: "old",
			createdAt: T0,
			expiresAt: null,
			lastUsedAt: null,
			revokedAt: oldRevokedAt,
		};
		const liveB = {
			id: newId("tok", T0),
			tokenHash: uid("hash"),
			username: b,
			name: "live",
			createdAt: T0,
			expiresAt: null,
			lastUsedAt: null,
			revokedAt: null,
		};
		await deps.db.insert(apiTokens).values([liveA, revokedA, liveB]);

		const T1 = T0 + 1_000;
		await deps.db.batch(
			revokeUsersAccessStmts(deps.db, {
				usersWhere: eq(users.username, a),
				now: T1,
			}),
		);

		expect(
			await deps.db.select().from(sessions).where(eq(sessions.idHash, hA)),
		).toHaveLength(0);
		expect(
			await deps.db.select().from(sessions).where(eq(sessions.idHash, hB)),
		).toHaveLength(1);
		const [afterLive] = await deps.db
			.select()
			.from(apiTokens)
			.where(eq(apiTokens.id, liveA.id));
		const [afterRevoked] = await deps.db
			.select()
			.from(apiTokens)
			.where(eq(apiTokens.id, revokedA.id));
		const [afterB] = await deps.db
			.select()
			.from(apiTokens)
			.where(eq(apiTokens.id, liveB.id));
		expect(afterLive?.revokedAt).toBe(T1);
		expect(afterRevoked?.revokedAt).toBe(oldRevokedAt);
		expect(afterB?.revokedAt).toBeNull();
	});
});

describe("password_login setting", () => {
	afterEach(async () => {
		await testDeps()
			.db.delete(settings)
			.where(eq(settings.key, PASSWORD_LOGIN_SETTING.key));
	});

	const passwordOff = (db: ReturnType<typeof testDeps>["db"]) =>
		upsertSetting(db, PASSWORD_LOGIN_SETTING.key, { enabled: false }, T0);

	async function seedPasswordUser(
		db: ReturnType<typeof testDeps>["db"],
		role: "admin" | "viewer" = "viewer",
	) {
		const username = uid("pw");
		await db.insert(users).values({
			username,
			role,
			passwordHash: PASSWORD_HASH,
			createdAt: T0,
			updatedAt: T0,
		});
		return username;
	}

	it("password-only user cannot sign in when password login is off", async () => {
		const deps = testDeps({ now: () => T0 });
		const username = await seedPasswordUser(deps.db);
		const idHash = uid("h");
		await insertSessionStmt(deps.db, { idHash, username, now: T0 });
		expect(await canUserSignIn(deps.db, username)).toBe(true);
		await passwordOff(deps.db);
		expect(await canUserSignIn(deps.db, username)).toBe(false);
		expect(await findSessionActor(deps.db, idHash, T0)).toBeUndefined();
	});

	it("SSO-bound user still signs in when password login is off", async () => {
		const deps = testDeps({ now: () => T0 });
		const pid = await seedProvider(deps.db);
		const email = `d-${crypto.randomUUID().slice(0, 8)}@x.io`;
		await deps.db
			.insert(ssoAllowedEmails)
			.values({ providerId: pid, email, createdAt: T0 });
		const username = uid("both");
		await deps.db.insert(users).values({
			username,
			role: "viewer",
			passwordHash: PASSWORD_HASH,
			ssoProviderId: pid,
			ssoSubject: "sub-d",
			ssoEmail: email,
			createdAt: T0,
			updatedAt: T0,
		});
		await passwordOff(deps.db);
		expect(await canUserSignIn(deps.db, username)).toBe(true);
	});

	it("corrupt row keeps password login", async () => {
		const deps = testDeps({ now: () => T0 });
		const username = await seedPasswordUser(deps.db);
		await deps.db.insert(settings).values({
			key: PASSWORD_LOGIN_SETTING.key,
			valueJson: "not json",
			updatedAt: T0,
		});
		expect(await canUserSignIn(deps.db, username)).toBe(true);
	});

	it("last admin guard fails when only a password admin remains and password login is off", async () => {
		const deps = testDeps({ now: () => T0 });
		await seedPasswordUser(deps.db, "admin");
		const err = await deps.db
			.batch([passwordOff(deps.db), lastAdminGuardStmt(deps.db)])
			.then(
				() => null,
				(e) => e as Error,
			);
		expect(err).not.toBeNull();
		expect(isLastAdminGuardViolation(err)).toBe(true);
	});
});
