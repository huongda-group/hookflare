import { beforeEach, describe, expect, it } from "vitest";
import {
	authorizationUrl,
	exchangeAndVerify,
	loadProvider,
	type OidcProvider,
	pkcePair,
	resetOidcCacheForTests,
} from "../../../src/admin/auth/oidc";
import type { OidcClientConfig } from "../../../src/admin/auth/oidc-config";
import { createFakeIdp } from "../../helpers/fake-idp";

const NOW = 1_800_000_000_000;
const CLIENT_ID = "hookflare-e2e";
const CLIENT_SECRET = "e2e-secret";

function configFor(
	issuer: string,
	overrides: Partial<OidcClientConfig> = {},
): OidcClientConfig {
	return {
		providerId: "ssp_00000000000000000000000000",
		issuer,
		clientId: CLIENT_ID,
		clientSecret: CLIENT_SECRET,
		...overrides,
	};
}

function validClaims(issuer: string, nonce: string, now: number = NOW) {
	return {
		iss: issuer,
		aud: CLIENT_ID,
		sub: "sub-alice",
		exp: Math.floor(now / 1000) + 3600,
		iat: Math.floor(now / 1000),
		nonce,
		email: "Alice@X.com",
		email_verified: true,
	};
}

function countUrl(requests: Request[], part: string): number {
	return requests.filter((r) => r.url.includes(part)).length;
}

beforeEach(() => {
	resetOidcCacheForTests();
});

describe("pkcePair", () => {
	it("returns a verifier and its S256 challenge", async () => {
		const { verifier, challenge } = await pkcePair();
		expect(verifier.length).toBeGreaterThanOrEqual(43);
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(verifier),
		);
		const bytes = new Uint8Array(digest);
		let binary = "";
		for (const b of bytes) binary += String.fromCharCode(b);
		const expected = btoa(binary)
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "");
		expect(challenge).toBe(expected);
	});
});

describe("authorizationUrl", () => {
	it("builds the code URL with PKCE S256", async () => {
		const fake = await createFakeIdp();
		const provider = (await loadProvider(
			fake.fetch,
			configFor(fake.issuer),
			NOW,
		)) as OidcProvider;
		const url = new URL(
			authorizationUrl(provider, configFor(fake.issuer), {
				redirectUri: "https://app.example.com/api/admin/v1/auth/sso/callback",
				state: "state-1",
				nonce: "nonce-1",
				challenge: "challenge-1",
			}),
		);
		expect(`${url.origin}${url.pathname}`).toBe(`${fake.issuer}/authorize`);
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
		expect(url.searchParams.get("redirect_uri")).toBe(
			"https://app.example.com/api/admin/v1/auth/sso/callback",
		);
		expect(url.searchParams.get("scope")).toBe("openid email");
		expect(url.searchParams.get("state")).toBe("state-1");
		expect(url.searchParams.get("nonce")).toBe("nonce-1");
		expect(url.searchParams.get("code_challenge")).toBe("challenge-1");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
	});
});

describe("loadProvider", () => {
	it("loads discovery and JWKS over https", async () => {
		const fake = await createFakeIdp();
		const provider = await loadProvider(
			fake.fetch,
			configFor(fake.issuer),
			NOW,
		);
		expect(provider).not.toBeNull();
		expect(provider?.authorizationEndpoint).toBe(`${fake.issuer}/authorize`);
		expect(provider?.tokenEndpoint).toBe(`${fake.issuer}/token`);
		expect(provider?.jwks.keys).toHaveLength(1);
		expect(countUrl(fake.requests, ".well-known")).toBe(1);
		expect(countUrl(fake.requests, "/jwks")).toBe(1);
	});

	it("caches by provider id even when the issuer matches", async () => {
		const fake = await createFakeIdp();
		const a = configFor(fake.issuer, {
			providerId: "ssp_00000000000000000000000001",
		});
		const b = configFor(fake.issuer, {
			providerId: "ssp_00000000000000000000000002",
		});
		await loadProvider(fake.fetch, a, NOW);
		expect(fake.requests).toHaveLength(2);
		await loadProvider(fake.fetch, b, NOW);
		expect(fake.requests).toHaveLength(4);
		await loadProvider(fake.fetch, a, NOW + 1000);
		expect(fake.requests).toHaveLength(4);
	});

	it("caches by issuer for 10 minutes and refetches after expiry", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		await loadProvider(fake.fetch, config, NOW);
		expect(fake.requests).toHaveLength(2);
		await loadProvider(fake.fetch, config, NOW + 1000);
		expect(fake.requests).toHaveLength(2);
		await loadProvider(fake.fetch, config, NOW + 600_001);
		expect(fake.requests).toHaveLength(4);
	});

	it("returns null when discovery issuer mismatches and refetches later", async () => {
		const fake = await createFakeIdp();
		const wrapped: typeof fetch = (async (input: unknown, init?: unknown) => {
			const res = await fake.fetch(input as string, init as RequestInit);
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes(".well-known")) {
				const body = (await res.json()) as Record<string, unknown>;
				return new Response(
					JSON.stringify({ ...body, issuer: "https://wrong.example.com" }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return res;
		}) as typeof fetch;
		expect(await loadProvider(wrapped, configFor(fake.issuer), NOW)).toBeNull();
		const before = fake.requests.length;
		expect(
			await loadProvider(wrapped, configFor(fake.issuer), NOW + 1),
		).toBeNull();
		expect(fake.requests.length).toBeGreaterThan(before);
	});

	it("returns null for a non-https discovered endpoint", async () => {
		const fake = await createFakeIdp();
		const wrapped: typeof fetch = (async (input: unknown, init?: unknown) => {
			const res = await fake.fetch(input as string, init as RequestInit);
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes(".well-known")) {
				const body = (await res.json()) as Record<string, unknown>;
				return new Response(
					JSON.stringify({
						...body,
						authorization_endpoint: "http://evil.example.com/auth",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return res;
		}) as typeof fetch;
		expect(await loadProvider(wrapped, configFor(fake.issuer), NOW)).toBeNull();
	});

	it("returns null when discovery is 500, and succeeds after recovery", async () => {
		const fake = await createFakeIdp();
		let fail = true;
		const wrapped: typeof fetch = (async (input: unknown, init?: unknown) => {
			const url = String(
				input instanceof Request ? (input as Request).url : input,
			);
			if (fail && url.includes(".well-known")) {
				return new Response("boom", { status: 500 });
			}
			return fake.fetch(input as string, init as RequestInit);
		}) as typeof fetch;
		const config = configFor(fake.issuer);
		expect(await loadProvider(wrapped, config, NOW)).toBeNull();
		fail = false;
		const provider = await loadProvider(wrapped, config, NOW + 1);
		expect(provider).not.toBeNull();
	});

	it("returns null when the fetch throws", async () => {
		const fake = await createFakeIdp();
		const throwing: typeof fetch = (async () => {
			throw new TypeError("simulated DNS failure");
		}) as typeof fetch;
		expect(
			await loadProvider(throwing, configFor(fake.issuer), NOW),
		).toBeNull();
	});

	it("returns null when JWKS fetch fails", async () => {
		const fake = await createFakeIdp();
		const wrapped: typeof fetch = (async (input: unknown, init?: unknown) => {
			const url = String(
				input instanceof Request ? (input as Request).url : input,
			);
			if (url.includes("/jwks")) {
				return new Response("nope", { status: 500 });
			}
			return fake.fetch(input as string, init as RequestInit);
		}) as typeof fetch;
		expect(await loadProvider(wrapped, configFor(fake.issuer), NOW)).toBeNull();
	});
});

describe("exchangeAndVerify happy paths", () => {
	it.each(["RS256", "ES256"] as const)(
		"verifies a token signed with %s",
		async (alg) => {
			const fake = await createFakeIdp({ alg });
			const config = configFor(fake.issuer);
			const provider = (await loadProvider(
				fake.fetch,
				config,
				NOW,
			)) as OidcProvider;
			const nonce = "nonce-happy";
			const idToken = await fake.signIdToken(validClaims(fake.issuer, nonce));
			let seenAuth: string | null = null;
			let seenBody = "";
			fake.setTokenResponse((req: Request) => {
				seenAuth = req.headers.get("authorization");
				return new Response(
					JSON.stringify({ id_token: idToken, token_type: "Bearer" }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			});
			const hooked: typeof fetch = (async (input: unknown, init?: unknown) => {
				const res = await fake.fetch(input as string, init as RequestInit);
				const url = String(
					input instanceof Request ? (input as Request).url : input,
				);
				if (url.includes("/token")) {
					const req =
						input instanceof Request
							? input
							: new Request(url, init as RequestInit);
					seenBody = await req.clone().text();
				}
				return res;
			}) as typeof fetch;
			const result = await exchangeAndVerify(hooked, provider, config, {
				code: "code-1",
				redirectUri: "https://app.example.com/cb",
				verifier: "verifier-1",
				nonce,
				now: NOW,
			});
			expect(result).toEqual({
				ok: true,
				subject: "sub-alice",
				email: "alice@x.com",
			});
			expect(seenAuth).toBe(`Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`);
			const params = new URLSearchParams(seenBody);
			expect(params.get("code_verifier")).toBe("verifier-1");
			expect(params.get("redirect_uri")).toBe("https://app.example.com/cb");
			expect(seenBody).toContain("code_verifier");
		},
	);
});

describe("exchangeAndVerify client authentication and claim forms", () => {
	it("form-urlencodes client credentials before Basic encoding", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer, {
			clientSecret: "p+s%:w d/\u00e9",
		});
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		const idToken = await fake.signIdToken(validClaims(fake.issuer, "n"));
		let seenAuth: string | null = null;
		fake.setTokenResponse((req: Request) => {
			seenAuth = req.headers.get("authorization");
			return new Response(JSON.stringify({ id_token: idToken }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});
		const result = await exchangeAndVerify(fake.fetch, provider, config, {
			code: "c",
			redirectUri: "https://app.example.com/cb",
			verifier: "v",
			nonce: "n",
			now: NOW,
		});
		expect(result.ok).toBe(true);
		expect(seenAuth).toBe(
			`Basic ${btoa(`${CLIENT_ID}:p%2Bs%25%3Aw+d%2F%C3%A9`)}`,
		);
	});

	it("accepts email_verified sent as the string true", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		const idToken = await fake.signIdToken({
			...validClaims(fake.issuer, "n"),
			email_verified: "true",
		});
		fake.setTokenResponse(
			new Response(JSON.stringify({ id_token: idToken }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		await expect(
			exchangeAndVerify(fake.fetch, provider, config, {
				code: "c",
				redirectUri: "https://app.example.com/cb",
				verifier: "v",
				nonce: "n",
				now: NOW,
			}),
		).resolves.toEqual({
			ok: true,
			subject: "sub-alice",
			email: "alice@x.com",
		});
	});
});

describe("exchangeAndVerify invalid", () => {
	const badClaimCases: Array<{
		name: string;
		mutate: (c: Record<string, unknown>) => void;
	}> = [
		{
			name: "wrong iss",
			mutate: (c) => {
				c.iss = "https://wrong.example.com";
			},
		},
		{
			name: "wrong aud",
			mutate: (c) => {
				c.aud = "other-client";
			},
		},
		{
			name: "azp mismatch",
			mutate: (c) => {
				c.azp = "other-client";
			},
		},
		{
			name: "exp 61s in the past",
			mutate: (c) => {
				c.exp = Math.floor(NOW / 1000) - 61;
			},
		},
		{
			name: "nonce mismatch",
			mutate: (c) => {
				c.nonce = "wrong-nonce";
			},
		},
		{
			name: "email_verified false",
			mutate: (c) => {
				c.email_verified = false;
			},
		},
		{
			name: "email_verified string false",
			mutate: (c) => {
				c.email_verified = "false";
			},
		},
		{
			name: "email_verified missing",
			mutate: (c) => {
				delete c.email_verified;
			},
		},
		{
			name: "missing email",
			mutate: (c) => {
				delete c.email;
			},
		},
		{
			name: "empty email",
			mutate: (c) => {
				c.email = "   ";
			},
		},
		{
			name: "missing sub",
			mutate: (c) => {
				delete c.sub;
			},
		},
	];

	it.each(badClaimCases.map((c) => c.name))("rejects %s", async (name) => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		const claims = validClaims(fake.issuer, "nonce-1") as unknown as Record<
			string,
			unknown
		>;
		badClaimCases.find((c) => c.name === name)?.mutate(claims);
		fake.setTokenResponse(
			new Response(
				JSON.stringify({ id_token: await fake.signIdToken(claims) }),
				{
					status: 200,
					headers: { "content-type": "application/json" },
				},
			),
		);
		const result = await exchangeAndVerify(fake.fetch, provider, config, {
			code: "code-1",
			redirectUri: "https://app.example.com/cb",
			verifier: "v",
			nonce: "nonce-1",
			now: NOW,
		});
		expect(result).toEqual({ ok: false, reason: "invalid" });
	});

	it("rejects alg none", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		const idToken = await fake.signIdToken(validClaims(fake.issuer, "n"), {
			alg: "none",
		});
		fake.setTokenResponse(
			new Response(JSON.stringify({ id_token: idToken }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		await expect(
			exchangeAndVerify(fake.fetch, provider, config, {
				code: "c",
				redirectUri: "https://app.example.com/cb",
				verifier: "v",
				nonce: "n",
				now: NOW,
			}),
		).resolves.toEqual({ ok: false, reason: "invalid" });
	});

	it("rejects HS256", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		const idToken = await fake.signIdToken(validClaims(fake.issuer, "n"), {
			alg: "HS256",
		});
		fake.setTokenResponse(
			new Response(JSON.stringify({ id_token: idToken }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		await expect(
			exchangeAndVerify(fake.fetch, provider, config, {
				code: "c",
				redirectUri: "https://app.example.com/cb",
				verifier: "v",
				nonce: "n",
				now: NOW,
			}),
		).resolves.toEqual({ ok: false, reason: "invalid" });
	});

	it("treats a 4xx JSON error as invalid", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		fake.setTokenResponse(
			new Response(JSON.stringify({ error: "invalid_grant" }), {
				status: 400,
				headers: { "content-type": "application/json" },
			}),
		);
		await expect(
			exchangeAndVerify(fake.fetch, provider, config, {
				code: "bad",
				redirectUri: "https://app.example.com/cb",
				verifier: "v",
				nonce: "n",
				now: NOW,
			}),
		).resolves.toEqual({ ok: false, reason: "invalid" });
	});

	it("treats a 2xx JSON body without id_token as invalid", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		fake.setTokenResponse(
			new Response(JSON.stringify({ token_type: "Bearer" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		await expect(
			exchangeAndVerify(fake.fetch, provider, config, {
				code: "c",
				redirectUri: "https://app.example.com/cb",
				verifier: "v",
				nonce: "n",
				now: NOW,
			}),
		).resolves.toEqual({ ok: false, reason: "invalid" });
	});
});

describe("exchangeAndVerify unavailable", () => {
	it("treats a token endpoint 500 as unavailable", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		fake.setTokenResponse(new Response("boom", { status: 500 }));
		await expect(
			exchangeAndVerify(fake.fetch, provider, config, {
				code: "c",
				redirectUri: "https://app.example.com/cb",
				verifier: "v",
				nonce: "n",
				now: NOW,
			}),
		).resolves.toEqual({ ok: false, reason: "unavailable" });
	});

	it("treats a 4xx HTML body as unavailable", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		fake.setTokenResponse(
			new Response("<html>bad</html>", {
				status: 400,
				headers: { "content-type": "text/html" },
			}),
		);
		await expect(
			exchangeAndVerify(fake.fetch, provider, config, {
				code: "c",
				redirectUri: "https://app.example.com/cb",
				verifier: "v",
				nonce: "n",
				now: NOW,
			}),
		).resolves.toEqual({ ok: false, reason: "unavailable" });
	});

	it("treats a non-JSON 2xx body as unavailable", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		fake.setTokenResponse(new Response("not json", { status: 200 }));
		await expect(
			exchangeAndVerify(fake.fetch, provider, config, {
				code: "c",
				redirectUri: "https://app.example.com/cb",
				verifier: "v",
				nonce: "n",
				now: NOW,
			}),
		).resolves.toEqual({ ok: false, reason: "unavailable" });
	});

	it("treats a throwing fetch as unavailable", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		const throwing: typeof fetch = (async () => {
			throw new TypeError("simulated TLS failure");
		}) as typeof fetch;
		await expect(
			exchangeAndVerify(throwing, provider, config, {
				code: "c",
				redirectUri: "https://app.example.com/cb",
				verifier: "v",
				nonce: "n",
				now: NOW,
			}),
		).resolves.toEqual({ ok: false, reason: "unavailable" });
	});
});

describe("JWKS rotation", () => {
	it("refetches JWKS once after rotateKey and verifies", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		const jwksBefore = countUrl(fake.requests, "/jwks");
		await fake.rotateKey();
		const nonce = "nonce-rot";
		const idToken = await fake.signIdToken(validClaims(fake.issuer, nonce));
		fake.setTokenResponse(
			new Response(JSON.stringify({ id_token: idToken }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const result = await exchangeAndVerify(fake.fetch, provider, config, {
			code: "c",
			redirectUri: "https://app.example.com/cb",
			verifier: "v",
			nonce,
			now: NOW,
		});
		expect(result).toEqual({
			ok: true,
			subject: "sub-alice",
			email: "alice@x.com",
		});
		expect(countUrl(fake.requests, "/jwks")).toBe(jwksBefore + 1);
	});

	it("returns invalid with exactly one refetch for an unknown kid", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		const jwksBefore = countUrl(fake.requests, "/jwks");
		const idToken = await fake.signIdToken(validClaims(fake.issuer, "n"), {
			kid: "ghost-kid",
		});
		fake.setTokenResponse(
			new Response(JSON.stringify({ id_token: idToken }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const result = await exchangeAndVerify(fake.fetch, provider, config, {
			code: "c",
			redirectUri: "https://app.example.com/cb",
			verifier: "v",
			nonce: "n",
			now: NOW,
		});
		expect(result).toEqual({ ok: false, reason: "invalid" });
		expect(countUrl(fake.requests, "/jwks")).toBe(jwksBefore + 1);
	});
});

describe("edge cases for full coverage", () => {
	function rewriteDiscovery(
		fake: { fetch: typeof fetch },
		rewrite: (body: Record<string, unknown>) => Record<string, unknown> | null,
	): typeof fetch {
		return (async (input: unknown, init?: unknown) => {
			const res = await fake.fetch(input as string, init as RequestInit);
			const url = String(
				input instanceof Request ? (input as Request).url : input,
			);
			if (url.includes(".well-known")) {
				const body = (await res.json()) as Record<string, unknown>;
				const next = rewrite(body);
				if (next === null) {
					return new Response("not json", {
						status: 200,
						headers: { "content-type": "text/plain" },
					});
				}
				return new Response(JSON.stringify(next), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return res;
		}) as typeof fetch;
	}

	it("returns null for a non-JSON discovery body", async () => {
		const fake = await createFakeIdp();
		const wrapped: typeof fetch = (async (input: unknown, init?: unknown) => {
			const url = String(
				input instanceof Request ? (input as Request).url : input,
			);
			if (url.includes(".well-known")) {
				return new Response("not json", { status: 200 });
			}
			return fake.fetch(input as string, init as RequestInit);
		}) as typeof fetch;
		expect(await loadProvider(wrapped, configFor(fake.issuer), NOW)).toBeNull();
	});

	it("returns null for a non-object discovery body", async () => {
		const fake = await createFakeIdp();
		const wrapped: typeof fetch = (async (input: unknown, init?: unknown) => {
			const url = String(
				input instanceof Request ? (input as Request).url : input,
			);
			if (url.includes(".well-known")) {
				return new Response("42", {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return fake.fetch(input as string, init as RequestInit);
		}) as typeof fetch;
		expect(await loadProvider(wrapped, configFor(fake.issuer), NOW)).toBeNull();
	});

	it("returns null when discovery fields are missing", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		expect(
			await loadProvider(
				rewriteDiscovery(fake, () => ({ issuer: fake.issuer })),
				config,
				NOW,
			),
		).toBeNull();
		resetOidcCacheForTests();
		expect(
			await loadProvider(
				rewriteDiscovery(fake, (b) => {
					const next = { ...b };
					delete next.token_endpoint;
					return next;
				}),
				config,
				NOW,
			),
		).toBeNull();
		resetOidcCacheForTests();
		expect(
			await loadProvider(
				rewriteDiscovery(fake, (b) => {
					const next = { ...b };
					delete next.jwks_uri;
					return next;
				}),
				config,
				NOW,
			),
		).toBeNull();
	});

	it("returns null for non-https token and jwks endpoints", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		expect(
			await loadProvider(
				rewriteDiscovery(fake, (b) => ({
					...b,
					token_endpoint: "http://evil.example.com/token",
				})),
				config,
				NOW,
			),
		).toBeNull();
		resetOidcCacheForTests();
		expect(
			await loadProvider(
				rewriteDiscovery(fake, (b) => ({
					...b,
					jwks_uri: "http://evil.example.com/jwks",
				})),
				config,
				NOW,
			),
		).toBeNull();
	});

	it("returns null for a JWKS body without keys", async () => {
		const fake = await createFakeIdp();
		const wrapped: typeof fetch = (async (input: unknown, init?: unknown) => {
			const url = String(
				input instanceof Request ? (input as Request).url : input,
			);
			if (url.includes("/jwks")) {
				return new Response(JSON.stringify({}), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return fake.fetch(input as string, init as RequestInit);
		}) as typeof fetch;
		expect(await loadProvider(wrapped, configFor(fake.issuer), NOW)).toBeNull();
	});

	it("treats null and scalar token bodies as invalid", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		for (const body of ["null", "42"]) {
			fake.setTokenResponse(
				new Response(body, {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);
			await expect(
				exchangeAndVerify(fake.fetch, provider, config, {
					code: "c",
					redirectUri: "https://app.example.com/cb",
					verifier: "v",
					nonce: "n",
					now: NOW,
				}),
			).resolves.toEqual({ ok: false, reason: "invalid" });
		}
	});

	it("treats a malformed id_token as invalid", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		fake.setTokenResponse(
			new Response(JSON.stringify({ id_token: "garbage" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		await expect(
			exchangeAndVerify(fake.fetch, provider, config, {
				code: "c",
				redirectUri: "https://app.example.com/cb",
				verifier: "v",
				nonce: "n",
				now: NOW,
			}),
		).resolves.toEqual({ ok: false, reason: "invalid" });
	});

	it("treats a token without kid and unknown key as invalid", async () => {
		const { generateKeyPair, SignJWT } = await import("jose");
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		const { privateKey } = await generateKeyPair("RS256");
		const claims = validClaims(fake.issuer, "n");
		const idToken = await new SignJWT(claims)
			.setProtectedHeader({ alg: "RS256" })
			.sign(privateKey);
		fake.setTokenResponse(
			new Response(JSON.stringify({ id_token: idToken }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const jwksBefore = countUrl(fake.requests, "/jwks");
		await expect(
			exchangeAndVerify(fake.fetch, provider, config, {
				code: "c",
				redirectUri: "https://app.example.com/cb",
				verifier: "v",
				nonce: "n",
				now: NOW,
			}),
		).resolves.toEqual({ ok: false, reason: "invalid" });
		expect(countUrl(fake.requests, "/jwks")).toBe(jwksBefore);
	});

	it("returns unavailable when the cache is gone during a kid refetch", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		resetOidcCacheForTests();
		const idToken = await fake.signIdToken(validClaims(fake.issuer, "n"), {
			kid: "ghost-kid",
		});
		fake.setTokenResponse(
			new Response(JSON.stringify({ id_token: idToken }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		await expect(
			exchangeAndVerify(fake.fetch, provider, config, {
				code: "c",
				redirectUri: "https://app.example.com/cb",
				verifier: "v",
				nonce: "n",
				now: NOW,
			}),
		).resolves.toEqual({ ok: false, reason: "unavailable" });
	});

	it("returns unavailable when a kid refetch returns bad JWKS", async () => {
		const fake = await createFakeIdp();
		const config = configFor(fake.issuer);
		const provider = (await loadProvider(
			fake.fetch,
			config,
			NOW,
		)) as OidcProvider;
		const wrapped: typeof fetch = (async (input: unknown, init?: unknown) => {
			const url = String(
				input instanceof Request ? (input as Request).url : input,
			);
			if (url.includes("/jwks") && countUrl(fake.requests, "/jwks") >= 1) {
				return new Response(JSON.stringify({}), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return fake.fetch(input as string, init as RequestInit);
		}) as typeof fetch;
		const idToken = await fake.signIdToken(validClaims(fake.issuer, "n"), {
			kid: "ghost-kid",
		});
		fake.setTokenResponse(
			new Response(JSON.stringify({ id_token: idToken }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		await expect(
			exchangeAndVerify(wrapped, provider, config, {
				code: "c",
				redirectUri: "https://app.example.com/cb",
				verifier: "v",
				nonce: "n",
				now: NOW,
			}),
		).resolves.toEqual({ ok: false, reason: "unavailable" });
	});

	it("loads through a trailing-slash issuer", async () => {
		const fake = await createFakeIdp({ issuer: "https://idp.example.com/" });
		const provider = await loadProvider(
			fake.fetch,
			configFor(fake.issuer),
			NOW,
		);
		expect(provider).not.toBeNull();
	});
});
