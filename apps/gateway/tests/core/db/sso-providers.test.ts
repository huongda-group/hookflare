import { describe, expect, it } from "vitest";
import {
	ssoAllowedEmails,
	ssoProviders,
	users,
} from "../../../src/core/db/schema";
import {
	getSsoProvider,
	isEmailAllowed,
	listAllowedEmails,
	listEnabledProviderOptions,
	listSsoProviders,
} from "../../../src/core/db/sso-providers";
import { newId } from "../../../src/core/ids";
import { testDeps } from "../../helpers/deps";

const T0 = 1_800_000_000_000;

describe("sso provider queries", () => {
	it("lists providers with allowlist and bound user counts", async () => {
		const deps = testDeps({ now: () => T0 });
		const a = newId("ssp", T0);
		const b = newId("ssp", T0 + 1);
		await deps.db.insert(ssoProviders).values([
			{
				id: a,
				name: "B-provider",
				issuer: "https://b.example.com",
				clientId: "cid",
				clientSecretEnc: "enc",
				clientSecretFingerprint: "fp",
				enabled: true,
				createdAt: T0,
				updatedAt: T0,
			},
			{
				id: b,
				name: "A-provider",
				issuer: "https://a.example.com",
				clientId: "cid",
				clientSecretEnc: "enc",
				clientSecretFingerprint: "fp",
				enabled: true,
				createdAt: T0 + 1,
				updatedAt: T0 + 1,
			},
		]);
		await deps.db.insert(ssoAllowedEmails).values([
			{ providerId: a, email: "a@x.io", createdAt: T0 },
			{ providerId: a, email: "b@x.io", createdAt: T0 },
		]);
		await deps.db.insert(users).values({
			username: "a@x.io",
			role: "viewer",
			passwordHash: null,
			ssoProviderId: a,
			ssoSubject: "sub1",
			ssoEmail: "a@x.io",
			createdAt: T0,
			updatedAt: T0,
		});

		const rows = await listSsoProviders(deps.db);
		expect(rows.map((r) => r.id)).toEqual([a, b]);
		expect(rows[0]).toMatchObject({
			allowedEmailCount: 2,
			boundUserCount: 1,
		});
		expect(rows[1]).toMatchObject({
			allowedEmailCount: 0,
			boundUserCount: 0,
		});

		expect((await getSsoProvider(deps.db, a))?.name).toBe("B-provider");
		expect(
			await getSsoProvider(deps.db, "ssp_00000000000000000000000000"),
		).toBeUndefined();

		expect(await listEnabledProviderOptions(deps.db)).toEqual([
			{ id: b, name: "A-provider" },
			{ id: a, name: "B-provider" },
		]);

		expect(await listAllowedEmails(deps.db, a)).toEqual(["a@x.io", "b@x.io"]);
		expect(await isEmailAllowed(deps.db, a, "a@x.io")).toBe(true);
		expect(await isEmailAllowed(deps.db, a, "missing@x.io")).toBe(false);
	});
});
