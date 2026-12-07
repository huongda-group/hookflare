import type { AppEnv } from "../../env";

export type OidcOnConfig = {
	mode: "on";
	issuer: string;
	clientId: string;
	clientSecret: string;
	displayName: string;
	adminEmails: ReadonlySet<string>;
};

export type OidcConfig =
	| { mode: "off" }
	| { mode: "misconfigured" }
	| OidcOnConfig;

export function normalizeEmail(raw: string): string {
	return raw.trim().toLowerCase();
}

export function isAllowedOidcUrl(url: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol === "https:") return true;
	if (parsed.protocol !== "http:") return false;
	return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
}

function parseAdminEmails(raw: string): ReadonlySet<string> {
	const out = new Set<string>();
	for (const part of raw.split(",")) {
		const email = normalizeEmail(part);
		if (email.length === 0) continue;
		if (email.length > 254) continue;
		if (!email.includes("@")) continue;
		out.add(email);
	}
	return out;
}

export function oidcAdminEmails(env: AppEnv): ReadonlySet<string> {
	return parseAdminEmails(env.OIDC_ADMIN_EMAILS ?? "");
}

export function oidcConfig(env: AppEnv): OidcConfig {
	const issuer = env.OIDC_ISSUER ?? "";
	const clientId = env.OIDC_CLIENT_ID ?? "";
	const clientSecret = env.OIDC_CLIENT_SECRET ?? "";
	const hasIssuer = issuer.length > 0;
	const hasClientId = clientId.length > 0;
	const hasSecret = clientSecret.length > 0;
	if (!hasIssuer && !hasClientId && !hasSecret) return { mode: "off" };
	if (!hasIssuer || !hasClientId || !hasSecret)
		return { mode: "misconfigured" };
	if (!isAllowedOidcUrl(issuer)) return { mode: "misconfigured" };
	const displayRaw = (env.OIDC_DISPLAY_NAME ?? "").trim();
	const adminEmails = oidcAdminEmails(env);
	return {
		mode: "on",
		issuer,
		clientId,
		clientSecret,
		displayName: displayRaw.length > 0 ? displayRaw : "SSO",
		adminEmails,
	};
}
