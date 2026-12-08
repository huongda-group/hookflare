import { describe, expect, it } from "vitest";
import { DecryptError } from "../../src/core/crypto";
import { ssoProviders } from "../../src/core/db/schema";
import { newId } from "../../src/core/ids";
import {
	loadEnabledProvider,
	loadEnabledProviderResult,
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
		await expect(loadEnabledProvider(deps.db, deps.env, b)).resolves.toBeNull();
		await expect(
			loadEnabledProviderResult(deps.db, deps.env, b),
		).resolves.toEqual({ kind: "broken" });
	});
});

describe("loadEnabledProviderResult", () => {
	async function insertProvider(
		deps: ReturnType<typeof testDeps>,
		id: string,
		sealed: { clientSecretEnc: string; clientSecretFingerprint: string },
		enabled = true,
	) {
		await deps.db.insert(ssoProviders).values({
			id,
			name: `R-${id.slice(-6)}`,
			issuer: `https://r-${id.slice(-6).toLowerCase()}.example.com`,
			clientId: "cid",
			clientSecretEnc: sealed.clientSecretEnc,
			clientSecretFingerprint: sealed.clientSecretFingerprint,
			enabled,
			createdAt: T0,
			updatedAt: T0,
		});
	}

	it("returns ok with the decrypted config for an enabled provider", async () => {
		const deps = testDeps({ now: () => T0 });
		const id = newId("ssp", T0);
		await insertProvider(
			deps,
			id,
			await sealClientSecret(deps.env, id, "ok-secret"),
		);
		await expect(
			loadEnabledProviderResult(deps.db, deps.env, id),
		).resolves.toEqual({
			kind: "ok",
			config: {
				providerId: id,
				issuer: `https://r-${id.slice(-6).toLowerCase()}.example.com`,
				clientId: "cid",
				clientSecret: "ok-secret",
			},
		});
	});

	it("returns missing for an unknown or disabled provider", async () => {
		const deps = testDeps({ now: () => T0 });
		const id = newId("ssp", T0);
		await insertProvider(
			deps,
			id,
			await sealClientSecret(deps.env, id, "off-secret"),
			false,
		);
		await expect(
			loadEnabledProviderResult(deps.db, deps.env, id),
		).resolves.toEqual({ kind: "missing" });
		await expect(
			loadEnabledProviderResult(
				deps.db,
				deps.env,
				"ssp_00000000000000000000000000",
			),
		).resolves.toEqual({ kind: "missing" });
	});

	it("returns broken when the stored secret cannot be decrypted", async () => {
		const deps = testDeps({ now: () => T0 });
		const id = newId("ssp", T0);
		await insertProvider(deps, id, {
			clientSecretEnc: "not-a-valid-ciphertext",
			clientSecretFingerprint: "fp",
		});
		await expect(
			loadEnabledProviderResult(deps.db, deps.env, id),
		).resolves.toEqual({ kind: "broken" });
		await expect(
			loadEnabledProvider(deps.db, deps.env, id),
		).resolves.toBeNull();
	});

	it("rethrows errors other than a decrypt failure", async () => {
		const deps = testDeps({ now: () => T0 });
		const id = newId("ssp", T0);
		await insertProvider(
			deps,
			id,
			await sealClientSecret(deps.env, id, "x-secret"),
		);
		const env = { ...deps.env, SECRETS_KEY: "" };
		const outcome = loadEnabledProviderResult(deps.db, env, id);
		await expect(outcome).rejects.toBeInstanceOf(Error);
		await expect(outcome).rejects.not.toBeInstanceOf(DecryptError);
	});
});
