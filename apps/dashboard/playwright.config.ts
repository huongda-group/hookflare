import { defineConfig } from "@playwright/test";

const PORT = 8788;
const SSO_PORT = 8789;
const FAKE_OIDC_PORT = process.env.FAKE_OIDC_PORT ?? "9400";
const SHARED_VARS = [
	"--var TURNSTILE_SITE_KEY:1x00000000000000000000AA",
	"--var TURNSTILE_SECRET_KEY:1x0000000000000000000000000000000AA",
	"--var SECRETS_KEY:ptOEPIGX3zAeX8aB1D0Fak+xg9RDepObO/sBwFUrRXI=",
].join(" ");
const SSO_VARS = [
	`--var OIDC_ISSUER:http://127.0.0.1:${FAKE_OIDC_PORT}`,
	"--var OIDC_CLIENT_ID:hookflare-e2e",
	"--var OIDC_CLIENT_SECRET:e2e-secret",
	'--var "OIDC_DISPLAY_NAME:Fake IdP"',
	"--var OIDC_ADMIN_EMAILS:owner@example.com",
].join(" ");

export default defineConfig({
	testDir: "./tests/e2e",
	timeout: 60_000,
	retries: process.env.CI ? 1 : 0,
	use: { baseURL: `http://127.0.0.1:${PORT}`, trace: "retain-on-failure" },
	webServer: [
		{
			command: "node ../../tools/fake-oidc/src/server.mjs",
			port: Number(FAKE_OIDC_PORT),
			env: { FAKE_OIDC_PORT },
			reuseExistingServer: false,
		},
		{
			command: `rm -rf ../../.wrangler/e2e && pnpm --dir ../.. exec wrangler d1 migrations apply DB --local --config apps/gateway/wrangler.jsonc --persist-to .wrangler/e2e && pnpm --dir ../.. exec wrangler dev --config apps/gateway/wrangler.jsonc --port ${PORT} ${SHARED_VARS} --persist-to .wrangler/e2e`,
			url: `http://127.0.0.1:${PORT}/healthz`,
			reuseExistingServer: false,
			timeout: 120_000,
		},
		{
			command: `rm -rf ../../.wrangler/e2e-sso && pnpm --dir ../.. exec wrangler d1 migrations apply DB --local --config apps/gateway/wrangler.jsonc --persist-to .wrangler/e2e-sso && pnpm --dir ../.. exec wrangler dev --config apps/gateway/wrangler.jsonc --port ${SSO_PORT} ${SHARED_VARS} ${SSO_VARS} --persist-to .wrangler/e2e-sso`,
			url: `http://127.0.0.1:${SSO_PORT}/healthz`,
			reuseExistingServer: false,
			timeout: 120_000,
		},
	],
});
