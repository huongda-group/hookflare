import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
	clearSsoFlowCookie,
	readSsoFlowCookie,
	SSO_COOKIE,
	SSO_FLOW_TTL_MS,
	type SsoFlow,
	setSsoFlowCookie,
} from "../../../src/admin/auth/sso-cookie";
import type { AppBindings } from "../../../src/app";
import { encryptSecret } from "../../../src/core/crypto";
import { testDeps } from "../../helpers/deps";

const NOW = 1_800_000_000_000;

function flowWith(exp: number): SsoFlow {
	return {
		state: "state-abc",
		nonce: "nonce-abc",
		verifier: "verifier-abc",
		next: "/events?x=1",
		providerId: "ssp_00000000000000000000000000",
		exp,
	};
}

function testApp(opts: { flow?: SsoFlow; now?: number } = {}) {
	const { env } = testDeps();
	const app = new Hono<AppBindings>();
	app.get("/set", async (c) => {
		await setSsoFlowCookie(c, opts.flow ?? flowWith(NOW + SSO_FLOW_TTL_MS));
		return c.text("set");
	});
	app.get("/read", async (c) => {
		const raw = c.req.query("now");
		const at = raw === undefined ? (opts.now ?? NOW) : Number(raw);
		const result = await readSsoFlowCookie(c, at);
		return c.json({ result });
	});
	app.get("/clear", (c) => {
		clearSsoFlowCookie(c);
		return c.text("cleared");
	});
	return {
		env,
		request: (url: string, init?: RequestInit) => app.request(url, init, env),
	};
}

function cookieValue(setCookie: string): string {
	const pair = setCookie.split(";")[0] ?? "";
	return pair.slice(pair.indexOf("=") + 1);
}

describe("sso flow cookie", () => {
	it("round-trips a flow", async () => {
		const t = testApp();
		const set = await t.request("https://hooks.example.com/set");
		expect(set.status).toBe(200);
		const header = set.headers.get("set-cookie") ?? "";
		const res = await t.request("https://hooks.example.com/read", {
			headers: { cookie: `${SSO_COOKIE}=${cookieValue(header)}` },
		});
		expect(await res.json()).toEqual({
			result: flowWith(NOW + SSO_FLOW_TTL_MS),
		});
	});

	it("returns null without a cookie", async () => {
		const t = testApp();
		const res = await t.request("https://hooks.example.com/read");
		expect(await res.json()).toEqual({ result: null });
	});

	it("returns null for a flipped ciphertext byte", async () => {
		const t = testApp();
		const set = await t.request("https://hooks.example.com/set");
		const header = set.headers.get("set-cookie") ?? "";
		const value = cookieValue(header);
		const at = 10;
		const flipped = `${value.slice(0, at)}${value[at] === "A" ? "g" : "A"}${value.slice(at + 1)}`;
		const res = await t.request("https://hooks.example.com/read", {
			headers: { cookie: `${SSO_COOKIE}=${flipped}` },
		});
		expect(await res.json()).toEqual({ result: null });
	});

	it("returns null when expired and the flow just before expiry", async () => {
		const exp = NOW;
		const t = testApp({ flow: flowWith(exp) });
		const set = await t.request("https://hooks.example.com/set");
		const header = set.headers.get("set-cookie") ?? "";
		const cookie = `${SSO_COOKIE}=${cookieValue(header)}`;
		const expired = await t.request(
			`https://hooks.example.com/read?now=${exp}`,
			{
				headers: { cookie },
			},
		);
		expect(await expired.json()).toEqual({ result: null });
		const valid = await t.request(
			`https://hooks.example.com/read?now=${exp - 1}`,
			{ headers: { cookie } },
		);
		expect(await valid.json()).toEqual({ result: flowWith(exp) });
	});

	it("returns null for non-JSON and wrong-shape ciphertexts", async () => {
		const t = testApp();
		for (const plaintext of ["{", "null", '"str"', '{"state":"x"}']) {
			const sealed = await encryptSecret(t.env, plaintext, "sso.flow");
			const res = await t.request("https://hooks.example.com/read", {
				headers: { cookie: `${SSO_COOKIE}=${sealed}` },
			});
			expect(await res.json(), plaintext).toEqual({ result: null });
		}
	});

	it("sets Lax, HttpOnly, path, and Max-Age attributes", async () => {
		const t = testApp();
		const set = await t.request("https://hooks.example.com/set");
		const header = set.headers.get("set-cookie") ?? "";
		expect(header).toContain(`${SSO_COOKIE}=`);
		expect(header).toContain("HttpOnly");
		expect(header).toContain("SameSite=Lax");
		expect(header).toContain("Path=/api/admin/v1/auth/sso");
		expect(header).toContain(`Max-Age=${SSO_FLOW_TTL_MS / 1000}`);
		expect(header).toContain("Secure");
	});

	it("omits Secure on loopback hosts", async () => {
		const t = testApp();
		for (const host of ["http://localhost:8787", "http://127.0.0.1:8787"]) {
			const set = await t.request(`${host}/set`);
			expect(set.headers.get("set-cookie") ?? "", host).not.toContain("Secure");
		}
	});

	it("returns null for a flow sealed without a provider id", async () => {
		const t = testApp();
		const legacy = {
			state: "state-abc",
			nonce: "nonce-abc",
			verifier: "verifier-abc",
			next: "/events?x=1",
			exp: NOW + SSO_FLOW_TTL_MS,
		};
		const sealed = await encryptSecret(
			t.env,
			JSON.stringify(legacy),
			"sso.flow",
		);
		const res = await t.request("https://hooks.example.com/read", {
			headers: { cookie: `${SSO_COOKIE}=${sealed}` },
		});
		expect(await res.json()).toEqual({ result: null });
	});

	it("never exposes the plaintext state or verifier", async () => {
		const t = testApp({
			flow: {
				state: "super-secret-state",
				nonce: "super-secret-nonce",
				verifier: "super-secret-verifier",
				next: "/",
				providerId: "ssp_00000000000000000000000000",
				exp: NOW + SSO_FLOW_TTL_MS,
			},
		});
		const set = await t.request("https://hooks.example.com/set");
		const value = cookieValue(set.headers.get("set-cookie") ?? "");
		expect(value).not.toContain("super-secret-state");
		expect(value).not.toContain("super-secret-verifier");
	});

	it("clears the cookie on the same path", async () => {
		const t = testApp();
		const res = await t.request("https://hooks.example.com/clear");
		const header = res.headers.get("set-cookie") ?? "";
		expect(header).toContain(`${SSO_COOKIE}=`);
		expect(header).toContain("Path=/api/admin/v1/auth/sso");
		expect(header).toContain("SameSite=Lax");
		expect(header).toMatch(/Max-Age=0/i);
	});
});
