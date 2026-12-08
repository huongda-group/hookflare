import { eq } from "drizzle-orm";
import type { OidcClientConfig } from "../admin/auth/oidc-config";
import type { Db } from "../deps";
import type { AppEnv } from "../env";
import {
	DecryptError,
	decryptSecret,
	encryptSecret,
	secretFingerprint,
} from "./crypto";
import { ssoProviders } from "./db/schema";

function providerAad(providerId: string): string {
	return `sso_provider:${providerId}`;
}

export async function sealClientSecret(
	env: AppEnv,
	providerId: string,
	secret: string,
): Promise<{ clientSecretEnc: string; clientSecretFingerprint: string }> {
	return {
		clientSecretEnc: await encryptSecret(env, secret, providerAad(providerId)),
		clientSecretFingerprint: await secretFingerprint(secret),
	};
}

export type EnabledProviderResult =
	| { kind: "ok"; config: OidcClientConfig }
	| { kind: "missing" }
	| { kind: "broken" };

export async function loadEnabledProviderResult(
	db: Db,
	env: AppEnv,
	providerId: string,
): Promise<EnabledProviderResult> {
	const [row] = await db
		.select()
		.from(ssoProviders)
		.where(eq(ssoProviders.id, providerId));
	if (!row || row.enabled !== true) return { kind: "missing" };
	let clientSecret: string;
	try {
		clientSecret = await decryptSecret(
			env,
			row.clientSecretEnc,
			providerAad(providerId),
		);
	} catch (err) {
		if (err instanceof DecryptError) return { kind: "broken" };
		throw err;
	}
	return {
		kind: "ok",
		config: {
			providerId: row.id,
			issuer: row.issuer,
			clientId: row.clientId,
			clientSecret,
		},
	};
}
