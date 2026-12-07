import { describe, expect, it } from "vitest";
import {
	isAllowedOidcUrl,
	normalizeEmail,
	oidcConfig,
} from "../../../src/admin/auth/oidc-config";
import type { AppEnv } from "../../../src/env";

function envWith(vars: Record<string, string | undefined>): AppEnv {
	return vars as unknown as AppEnv;
}

describe("normalizeEmail", () => {
	it("trims and lowercases", () => {
		expect(normalizeEmail("  Alice@X.IO ")).toBe("alice@x.io");
	});
});

describe("isAllowedOidcUrl", () => {
	it("allows https and localhost http", () => {
		expect(isAllowedOidcUrl("https://idp.example.com/x")).toBe(true);
		expect(isAllowedOidcUrl("http://localhost:9400/x")).toBe(true);
		expect(isAllowedOidcUrl("http://127.0.0.1:9400/x")).toBe(true);
	});

	it("rejects other schemes, hosts, and garbage", () => {
		expect(isAllowedOidcUrl("ftp://x")).toBe(false);
		expect(isAllowedOidcUrl("not a url")).toBe(false);
		expect(isAllowedOidcUrl("http://example.com/x")).toBe(false);
	});
});

describe("oidcConfig", () => {
	it("is off when issuer, client id, and secret are all empty", () => {
		expect(
			oidcConfig(
				envWith({
					OIDC_ISSUER: "",
					OIDC_CLIENT_ID: "",
					OIDC_CLIENT_SECRET: "",
				}),
			),
		).toEqual({ mode: "off" });
		expect(oidcConfig(envWith({}))).toEqual({ mode: "off" });
	});

	it("is on when all three are set", () => {
		const config = oidcConfig(
			envWith({
				OIDC_ISSUER: "https://idp.example.com",
				OIDC_CLIENT_ID: "client-1",
				OIDC_CLIENT_SECRET: "secret-1",
			}),
		);
		expect(config.mode).toBe("on");
		if (config.mode === "on") {
			expect(config.issuer).toBe("https://idp.example.com");
			expect(config.clientId).toBe("client-1");
			expect(config.clientSecret).toBe("secret-1");
			expect(config.displayName).toBe("SSO");
			expect(config.adminEmails.size).toBe(0);
		}
	});

	it("treats every partial combination as misconfigured", () => {
		const cases: Array<Record<string, string>> = [
			{ OIDC_ISSUER: "https://idp.example.com" },
			{ OIDC_CLIENT_ID: "client-1" },
			{ OIDC_CLIENT_SECRET: "secret-1" },
			{
				OIDC_ISSUER: "https://idp.example.com",
				OIDC_CLIENT_ID: "client-1",
			},
			{
				OIDC_ISSUER: "https://idp.example.com",
				OIDC_CLIENT_SECRET: "secret-1",
			},
			{ OIDC_CLIENT_ID: "client-1", OIDC_CLIENT_SECRET: "secret-1" },
		];
		for (const vars of cases) {
			expect(
				oidcConfig(
					envWith({
						OIDC_ISSUER: "",
						OIDC_CLIENT_ID: "",
						OIDC_CLIENT_SECRET: "",
						...vars,
					}),
				),
				JSON.stringify(vars),
			).toEqual({ mode: "misconfigured" });
		}
		expect(
			oidcConfig(envWith({ OIDC_ISSUER: "https://idp.example.com" })),
		).toEqual({ mode: "misconfigured" });
	});

	it("defaults an empty display name to SSO and keeps a custom one", () => {
		const blank = oidcConfig(
			envWith({
				OIDC_ISSUER: "https://idp.example.com",
				OIDC_CLIENT_ID: "c",
				OIDC_CLIENT_SECRET: "s",
				OIDC_DISPLAY_NAME: "",
			}),
		);
		expect(blank.mode).toBe("on");
		if (blank.mode === "on") expect(blank.displayName).toBe("SSO");
		const custom = oidcConfig(
			envWith({
				OIDC_ISSUER: "https://idp.example.com",
				OIDC_CLIENT_ID: "c",
				OIDC_CLIENT_SECRET: "s",
				OIDC_DISPLAY_NAME: "Fake IdP",
			}),
		);
		if (custom.mode === "on") expect(custom.displayName).toBe("Fake IdP");
	});

	it("parses admin emails trimmed and lowercased", () => {
		const config = oidcConfig(
			envWith({
				OIDC_ISSUER: "https://idp.example.com",
				OIDC_CLIENT_ID: "c",
				OIDC_CLIENT_SECRET: "s",
				OIDC_ADMIN_EMAILS: " A@x.com, ,b@y.com ",
			}),
		);
		expect(config.mode).toBe("on");
		if (config.mode === "on") {
			expect([...config.adminEmails].sort()).toEqual(["a@x.com", "b@y.com"]);
		}
	});

	it("keeps the issuer verbatim, including a trailing slash", () => {
		const config = oidcConfig(
			envWith({
				OIDC_ISSUER: "https://idp.example.com/realms/x/",
				OIDC_CLIENT_ID: "c",
				OIDC_CLIENT_SECRET: "s",
			}),
		);
		expect(config.mode).toBe("on");
		if (config.mode === "on") {
			expect(config.issuer).toBe("https://idp.example.com/realms/x/");
		}
	});

	it("rejects a public http issuer but allows loopback http", () => {
		expect(
			oidcConfig(
				envWith({
					OIDC_ISSUER: "http://example.com",
					OIDC_CLIENT_ID: "c",
					OIDC_CLIENT_SECRET: "s",
				}),
			),
		).toEqual({ mode: "misconfigured" });
		const loopback = oidcConfig(
			envWith({
				OIDC_ISSUER: "http://127.0.0.1:9400",
				OIDC_CLIENT_ID: "c",
				OIDC_CLIENT_SECRET: "s",
			}),
		);
		expect(loopback.mode).toBe("on");
	});

	it("drops admin emails that are too long or have no at-sign", () => {
		const long = `${"a".repeat(250)}@x.io`;
		expect(long.length).toBeGreaterThan(254);
		const config = oidcConfig(
			envWith({
				OIDC_ISSUER: "https://idp.example.com",
				OIDC_CLIENT_ID: "c",
				OIDC_CLIENT_SECRET: "s",
				OIDC_ADMIN_EMAILS: `${long},not-an-email,good@y.com`,
			}),
		);
		expect(config.mode).toBe("on");
		if (config.mode === "on") {
			expect([...config.adminEmails]).toEqual(["good@y.com"]);
		}
	});
});
