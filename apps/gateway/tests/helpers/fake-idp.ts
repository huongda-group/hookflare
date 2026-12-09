import { exportJWK, generateKeyPair, type JSONWebKeySet, SignJWT } from "jose";

export type FakeIdpOptions = {
	issuer?: string;
	alg?: "RS256" | "ES256";
};

export type SignIdTokenOptions = {
	kid?: string;
	alg?: string;
};

function base64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function unsignedToken(
	header: Record<string, unknown>,
	payload: Record<string, unknown>,
): string {
	const h = base64UrlEncode(new TextEncoder().encode(JSON.stringify(header)));
	const p = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
	return `${h}.${p}.`;
}

export type TokenResponder =
	| Response
	| ((req: Request) => Response | Promise<Response>);

export async function createFakeIdp(opts: FakeIdpOptions = {}): Promise<{
	fetch: typeof fetch;
	issuer: string;
	requests: Request[];
	signIdToken: (
		claims: Record<string, unknown>,
		signOpts?: SignIdTokenOptions,
	) => Promise<string>;
	setTokenResponse: (r: TokenResponder) => void;
	rotateKey: () => Promise<void>;
}> {
	const issuer = opts.issuer ?? "https://idp.example.com";
	const prefix = issuer.replace(/\/+$/, "");
	const discoveryUrl = `${prefix}/.well-known/openid-configuration`;
	const authorizeUrl = `${prefix}/authorize`;
	const tokenUrl = `${prefix}/token`;
	const jwksUrl = `${prefix}/jwks`;
	const requests: Request[] = [];

	const alg: "RS256" | "ES256" = opts.alg ?? "RS256";
	let kid = "key-1";
	let keyIndex = 1;
	let keypair = await generateKeyPair(alg);
	let publicJwk = await exportJWK(keypair.publicKey);
	publicJwk = { ...publicJwk, kid, use: "sig" };

	let tokenResponse: TokenResponder = new Response(
		JSON.stringify({ token_type: "Bearer", expires_in: 3600 }),
		{ status: 200, headers: { "content-type": "application/json" } },
	);

	function jwks(): JSONWebKeySet {
		return { keys: [publicJwk] };
	}

	async function signIdToken(
		claims: Record<string, unknown>,
		signOpts: SignIdTokenOptions = {},
	): Promise<string> {
		const useAlg = signOpts.alg ?? alg;
		const useKid = signOpts.kid ?? kid;
		if (useAlg === "none") {
			return unsignedToken({ alg: "none", typ: "JWT" }, claims);
		}
		if (useAlg === "HS256") {
			const secret = new TextEncoder().encode("fake-hs256-secret");
			return new SignJWT(claims)
				.setProtectedHeader({ alg: "HS256", kid: useKid, typ: "JWT" })
				.sign(secret);
		}
		return new SignJWT(claims)
			.setProtectedHeader({ alg, kid: useKid, typ: "JWT" })
			.sign(keypair.privateKey);
	}

	async function rotateKey(): Promise<void> {
		keyIndex += 1;
		kid = `key-${keyIndex}`;
		keypair = await generateKeyPair(alg);
		publicJwk = { ...(await exportJWK(keypair.publicKey)), kid, use: "sig" };
	}

	function setTokenResponse(r: TokenResponder): void {
		tokenResponse = r;
	}

	async function fetchImpl(
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> {
		const req =
			input instanceof Request ? input : new Request(input.toString(), init);
		requests.push(req);
		const url = new URL(req.url);
		const target = `${url.origin}${url.pathname}`;
		if (req.method === "GET" && target === discoveryUrl) {
			return new Response(
				JSON.stringify({
					issuer,
					authorization_endpoint: authorizeUrl,
					token_endpoint: tokenUrl,
					jwks_uri: jwksUrl,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (req.method === "GET" && target === jwksUrl) {
			return new Response(JSON.stringify(jwks()), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		if (req.method === "POST" && target === tokenUrl) {
			if (typeof tokenResponse === "function") return tokenResponse(req);
			return tokenResponse.clone();
		}
		return new Response("not found", { status: 404 });
	}

	return {
		fetch: fetchImpl as typeof fetch,
		issuer,
		requests,
		signIdToken,
		setTokenResponse,
		rotateKey,
	};
}
