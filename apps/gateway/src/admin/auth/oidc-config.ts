export function normalizeEmail(raw: string): string {
	return raw.trim().toLowerCase();
}

export type OidcClientConfig = {
	providerId: string;
	issuer: string;
	clientId: string;
	clientSecret: string;
};
