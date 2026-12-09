import { isAllowedOidcUrl } from "@hookflare/shared";
import {
	createLocalJWKSet,
	decodeProtectedHeader,
	type JSONWebKeySet,
	jwtVerify,
} from "jose";
import { normalizeEmail, type OidcClientConfig } from "./oidc-config";

export type OidcProvider = {
	authorizationEndpoint: string;
	tokenEndpoint: string;
	jwks: JSONWebKeySet;
};

export type ExchangeResult =
	| { ok: true; subject: string; email: string }
	| { ok: false; reason: "unavailable" | "invalid" };

const DISCOVERY_TTL_MS = 600_000;
const CLOCK_TOLERANCE_S = 60;
const ALGORITHMS = ["RS256", "ES256"];

type CacheEntry = {
	provider: OidcProvider;
	jwksUri: string;
	expiresAt: number;
};

const providerCache = new Map<string, CacheEntry>();

export function resetOidcCacheForTests(): void {
	providerCache.clear();
}

function base64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function discoveryUrl(issuer: string): string {
	return `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
}

async function fetchJson(fetchFn: typeof fetch, url: string): Promise<unknown> {
	let res: Response;
	try {
		res = await fetchFn(url, { headers: { accept: "application/json" } });
	} catch {
		return null;
	}
	if (!res.ok) return null;
	try {
		return await res.json();
	} catch {
		return null;
	}
}

function isJwks(doc: unknown): doc is JSONWebKeySet {
	return (
		typeof doc === "object" &&
		doc !== null &&
		Array.isArray((doc as { keys?: unknown }).keys)
	);
}

export async function loadProvider(
	fetchFn: typeof fetch,
	config: OidcClientConfig,
	now: number,
): Promise<OidcProvider | null> {
	const cached = providerCache.get(`${config.providerId}\n${config.issuer}`);
	if (cached && cached.expiresAt > now) return cached.provider;
	const doc = (await fetchJson(fetchFn, discoveryUrl(config.issuer))) as Record<
		string,
		unknown
	> | null;
	if (!doc || typeof doc !== "object") return null;
	if (doc.issuer !== config.issuer) return null;
	const authorizationEndpoint = doc.authorization_endpoint;
	const tokenEndpoint = doc.token_endpoint;
	const jwksUri = doc.jwks_uri;
	if (
		typeof authorizationEndpoint !== "string" ||
		!isAllowedOidcUrl(authorizationEndpoint)
	) {
		return null;
	}
	if (typeof tokenEndpoint !== "string" || !isAllowedOidcUrl(tokenEndpoint)) {
		return null;
	}
	if (typeof jwksUri !== "string" || !isAllowedOidcUrl(jwksUri)) return null;
	const jwksDoc = await fetchJson(fetchFn, jwksUri);
	if (!isJwks(jwksDoc)) return null;
	const provider: OidcProvider = {
		authorizationEndpoint,
		tokenEndpoint,
		jwks: jwksDoc,
	};
	providerCache.set(`${config.providerId}\n${config.issuer}`, {
		provider,
		jwksUri,
		expiresAt: now + DISCOVERY_TTL_MS,
	});
	return provider;
}

export async function pkcePair(): Promise<{
	verifier: string;
	challenge: string;
}> {
	const verifierBytes = crypto.getRandomValues(new Uint8Array(32));
	const verifier = base64Url(verifierBytes);
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(verifier),
	);
	return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

function formUrlEncode(value: string): string {
	return encodeURIComponent(value).replace(/%20/g, "+");
}

function basicClientCredentials(config: OidcClientConfig): string {
	return `Basic ${btoa(`${formUrlEncode(config.clientId)}:${formUrlEncode(config.clientSecret)}`)}`;
}

function isEmailVerifiedClaim(value: unknown): boolean {
	return value === true || value === "true";
}

export function authorizationUrl(
	provider: OidcProvider,
	config: OidcClientConfig,
	a: { redirectUri: string; state: string; nonce: string; challenge: string },
): string {
	const params = new URLSearchParams({
		response_type: "code",
		client_id: config.clientId,
		redirect_uri: a.redirectUri,
		scope: "openid email",
		state: a.state,
		nonce: a.nonce,
		code_challenge: a.challenge,
		code_challenge_method: "S256",
	});
	return `${provider.authorizationEndpoint}?${params.toString()}`;
}

async function refetchJwks(
	fetchFn: typeof fetch,
	config: OidcClientConfig,
	provider: OidcProvider,
): Promise<boolean> {
	const entry = providerCache.get(`${config.providerId}\n${config.issuer}`);
	if (!entry) return false;
	const fresh = await fetchJson(fetchFn, entry.jwksUri);
	if (!isJwks(fresh)) return false;
	provider.jwks = fresh;
	entry.provider.jwks = fresh;
	return true;
}

export async function exchangeAndVerify(
	fetchFn: typeof fetch,
	provider: OidcProvider,
	config: OidcClientConfig,
	a: {
		code: string;
		redirectUri: string;
		verifier: string;
		nonce: string;
		now: number;
	},
): Promise<ExchangeResult> {
	let res: Response;
	try {
		res = await fetchFn(provider.tokenEndpoint, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				authorization: basicClientCredentials(config),
				accept: "application/json",
			},
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code: a.code,
				redirect_uri: a.redirectUri,
				code_verifier: a.verifier,
			}).toString(),
		});
	} catch {
		return { ok: false, reason: "unavailable" };
	}
	if (!res.ok) {
		if (res.status >= 400 && res.status < 500) {
			try {
				await res.json();
				return { ok: false, reason: "invalid" };
			} catch {
				return { ok: false, reason: "unavailable" };
			}
		}
		return { ok: false, reason: "unavailable" };
	}
	let data: unknown;
	try {
		data = await res.json();
	} catch {
		return { ok: false, reason: "unavailable" };
	}
	if (
		typeof data !== "object" ||
		data === null ||
		typeof (data as { id_token?: unknown }).id_token !== "string"
	) {
		return { ok: false, reason: "invalid" };
	}
	const idToken = (data as { id_token: string }).id_token;
	let kid: string | undefined;
	try {
		kid = decodeProtectedHeader(idToken).kid;
	} catch {
		return { ok: false, reason: "invalid" };
	}
	if (
		typeof kid === "string" &&
		!provider.jwks.keys.some((k) => (k as { kid?: unknown }).kid === kid)
	) {
		const refreshed = await refetchJwks(fetchFn, config, provider);
		if (!refreshed) return { ok: false, reason: "unavailable" };
		if (!provider.jwks.keys.some((k) => (k as { kid?: unknown }).kid === kid)) {
			return { ok: false, reason: "invalid" };
		}
	}
	let subject: unknown;
	let email: unknown;
	let emailVerified: unknown;
	let tokenNonce: unknown;
	let azp: unknown;
	try {
		const verified = await jwtVerify(
			idToken,
			createLocalJWKSet(provider.jwks),
			{
				algorithms: ALGORITHMS,
				issuer: config.issuer,
				audience: config.clientId,
				clockTolerance: CLOCK_TOLERANCE_S,
				currentDate: new Date(a.now),
			},
		);
		subject = verified.payload.sub;
		email = verified.payload.email;
		emailVerified = verified.payload.email_verified;
		tokenNonce = verified.payload.nonce;
		azp = verified.payload.azp;
	} catch {
		return { ok: false, reason: "invalid" };
	}
	if (typeof subject !== "string" || subject.length === 0) {
		return { ok: false, reason: "invalid" };
	}
	if (typeof email !== "string" || email.trim().length === 0) {
		return { ok: false, reason: "invalid" };
	}
	if (!isEmailVerifiedClaim(emailVerified)) {
		return { ok: false, reason: "invalid" };
	}
	if (tokenNonce !== a.nonce) return { ok: false, reason: "invalid" };
	if (azp !== undefined && azp !== config.clientId) {
		return { ok: false, reason: "invalid" };
	}
	return { ok: true, subject, email: normalizeEmail(email) };
}
