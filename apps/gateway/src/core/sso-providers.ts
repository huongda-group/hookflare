import type { AppEnv } from "../env";
import type { Db } from "../deps";
import { decryptSecret, encryptSecret, secretFingerprint } from "./crypto";
import type { OidcClientConfig } from "../admin/auth/oidc-config";
import { ssoProviders } from "./db/schema";
import { eq } from "drizzle-orm";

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

export async function loadEnabledProvider(
	db: Db,
	env: AppEnv,
	providerId: string,
): Promise<OidcClientConfig | null> {
	const [row] = await db
		.select()
		.from(ssoProviders)
		.where(eq(ssoProviders.id, providerId));
	if (!row || row.enabled !== true) return null;
	const clientSecret = await decryptSecret(
		env,
		row.clientSecretEnc,
		providerAad(providerId),
	);
	return {
		providerId: row.id,
		issuer: row.issuer,
		clientId: row.clientId,
		clientSecret,
	};
}
