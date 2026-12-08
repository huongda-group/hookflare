import { describe, expect, it } from "vitest";
import { DecryptError } from "../../src/core/crypto";
import { ssoProviders } from "../../src/core/db/schema";
import { newId } from "../../src/core/ids";
import {
	loadEnabledProvider,
	sealClientSecret,
} from "../../src/core/sso-providers";
import { testDeps } from "../helpers/deps";

const T0 = 1_800_000_000_000;

describe("sealClientSecret and loadEnabledProvider", () => {
	it("round-trips the secret through an enabled provider", async () => {
		const deps = testDeps({ now: () => T0 });
		const id = newId("ssp", T0);
		const { clientSecretEnc, clientSecretFingerprint } = await sealClientSecret(
			deps.env,
			id,
			"super-secret",
		);
		expect(clientSecretFingerprint.length).toBeGreaterThan(0);
		await deps.db.insert(ssoProviders).values({
			id,
			name: "Acme",
			issuer: "https://idp.example.com",
			clientId: "cid",
			clientSecretEnc,
			clientSecretFingerprint,
			enabled: true,
			createdAt: T0,
			updatedAt: T0,
		});
		const loaded = await loadEnabledProvider(deps.db, deps.env, id);
		expect(loaded).toMatchObject({
			providerId: id,
			issuer: "https://idp.example.com",
			clientId: "cid",
			clientSecret: "super-secret",
		});
	});

	it("returns null for a disabled or unknown provider", async () => {
		const deps = testDeps({ now: () => T0 });
		const id = newId("ssp", T0);
		const sealed = await sealClientSecret(deps.env, id, "s3cr3t");
		await deps.db.insert(ssoProviders).values({
			id,
			name: "Off",
			issuer: "https://off.example.com",
			clientId: "cid",
			clientSecretEnc: sealed.clientSecretEnc,
			clientSecretFingerprint: sealed.clientSecretFingerprint,
			enabled: false,
			createdAt: T0,
			updatedAt: T0,
		});
		await expect(
			loadEnabledProvider(deps.db, deps.env, id),
		).resolves.toBeNull();
		await expect(
			loadEnabledProvider(deps.db, deps.env, "ssp_00000000000000000000000000"),
		).resolves.toBeNull();
	});

	it("refuses to open a secret sealed for another provider", async () => {
		const deps = testDeps({ now: () => T0 });
		const a = newId("ssp", T0);
		const b = newId("ssp", T0 + 1);
		const sealedA = await sealClientSecret(deps.env, a, "secret-a");
		await deps.db.insert(ssoProviders).values({
			id: b,
			name: "B",
			issuer: "https://b.example.com",
			clientId: "cid",
			clientSecretEnc: sealedA.clientSecretEnc,
			clientSecretFingerprint: sealedA.clientSecretFingerprint,
			enabled: true,
			createdAt: T0,
			updatedAt: T0,
		});
		await expect(
			loadEnabledProvider(deps.db, deps.env, b),
		).rejects.toBeInstanceOf(DecryptError);
	});
});
