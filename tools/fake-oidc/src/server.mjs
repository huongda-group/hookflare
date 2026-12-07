import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const port = Number(process.env.FAKE_OIDC_PORT ?? "9400");
const issuer = `http://127.0.0.1:${port}`;
const clientId = process.env.FAKE_OIDC_CLIENT_ID ?? "hookflare-e2e";
const clientSecret = process.env.FAKE_OIDC_CLIENT_SECRET ?? "e2e-secret";

const keypair = await generateKeyPair("RS256");
const publicJwk = {
	...(await exportJWK(keypair.publicKey)),
	kid: "fake-key-1",
	use: "sig",
	alg: "RS256",
};

const codes = new Map();

function base64Url(bytes) {
	return Buffer.from(bytes)
		.toString("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function escapeHtml(value) {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function json(res, status, body) {
	const text = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json" });
	res.end(text);
}

function authorizePage(params) {
	const hidden = [
		"client_id",
		"redirect_uri",
		"state",
		"nonce",
		"code_challenge",
		"code_challenge_method",
	]
		.map(
			(name) =>
				`<input type="hidden" name="${name}" value="${escapeHtml(params.get(name))}">`,
		)
		.join("\n");
	return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Fake IdP</title></head>
<body>
<h1>Fake IdP</h1>
<form method="get" action="/continue">
${hidden}
<label>Email <input type="email" name="email" autofocus></label>
<button type="submit">Continue</button>
</form>
</body>
</html>`;
}

const server = createServer(async (req, res) => {
	try {
		const url = new URL(req.url ?? "/", issuer);
		if (
			req.method === "GET" &&
			url.pathname === "/.well-known/openid-configuration"
		) {
			json(res, 200, {
				issuer,
				authorization_endpoint: `${issuer}/authorize`,
				token_endpoint: `${issuer}/token`,
				jwks_uri: `${issuer}/jwks`,
			});
			return;
		}
		if (req.method === "GET" && url.pathname === "/jwks") {
			json(res, 200, { keys: [publicJwk] });
			return;
		}
		if (req.method === "GET" && url.pathname === "/authorize") {
			const html = authorizePage(url.searchParams);
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(html);
			return;
		}
		if (req.method === "GET" && url.pathname === "/continue") {
			const email = (url.searchParams.get("email") ?? "").trim();
			const state = url.searchParams.get("state") ?? "";
			const redirectUri = url.searchParams.get("redirect_uri") ?? "";
			if (!email || !state || !redirectUri) {
				res.writeHead(400, { "content-type": "text/plain" });
				res.end("missing email, state, or redirect_uri");
				return;
			}
			const code = base64Url(randomBytes(24));
			codes.set(code, {
				email: email.toLowerCase(),
				nonce: url.searchParams.get("nonce") ?? "",
				challenge: url.searchParams.get("code_challenge") ?? "",
				redirectUri,
			});
			const target = new URL(redirectUri);
			target.searchParams.set("code", code);
			target.searchParams.set("state", state);
			res.writeHead(302, { location: target.toString() });
			res.end();
			return;
		}
		if (req.method === "POST" && url.pathname === "/token") {
			const body = new URLSearchParams(await readBody(req));
			const expectedAuth =
				"Basic " +
				Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
			const provided = req.headers.authorization ?? "";
			const authOk =
				provided.length === expectedAuth.length &&
				timingSafeEqual(Buffer.from(provided), Buffer.from(expectedAuth));
			const code = body.get("code") ?? "";
			const pending = codes.get(code);
			const verifier = body.get("code_verifier") ?? "";
			const challenge = base64Url(
				createHash("sha256").update(verifier, "utf8").digest(),
			);
			if (
				body.get("grant_type") !== "authorization_code" ||
				!authOk ||
				!pending ||
				challenge !== pending.challenge ||
				(body.get("redirect_uri") ?? "") !== pending.redirectUri
			) {
				json(res, 400, { error: "invalid_grant" });
				return;
			}
			codes.delete(code);
			const now = Math.floor(Date.now() / 1000);
			const idToken = await new SignJWT({
				iss: issuer,
				sub: `sub-${pending.email}`,
				aud: clientId,
				exp: now + 3600,
				iat: now,
				nonce: pending.nonce,
				email: pending.email,
				email_verified: true,
			})
				.setProtectedHeader({ alg: "RS256", kid: publicJwk.kid, typ: "JWT" })
				.sign(keypair.privateKey);
			json(res, 200, {
				access_token: base64Url(randomBytes(24)),
				token_type: "Bearer",
				expires_in: 3600,
				id_token: idToken,
			});
			return;
		}
		if (req.method === "GET" && url.pathname === "/") {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("fake-oidc");
			return;
		}
		res.writeHead(404, { "content-type": "text/plain" });
		res.end("not found");
	} catch {
		res.writeHead(500, { "content-type": "text/plain" });
		res.end("internal error");
	}
});

server.listen(port, "127.0.0.1");

function shutdown() {
	server.close(() => process.exit(0));
	setTimeout(() => process.exit(0), 1000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
