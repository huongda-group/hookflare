import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppBindings } from "../../app";
import { decryptSecret, encryptSecret } from "../../core/crypto";

export const SSO_COOKIE = "hookflare_sso";
export const SSO_FLOW_TTL_MS = 600_000;

export type SsoFlow = {
	state: string;
	nonce: string;
	verifier: string;
	next: string;
	providerId: string;
	exp: number;
};

const COOKIE_PATH = "/api/admin/v1/auth/sso";
const FLOW_CONTEXT = "sso.flow";

function isLocalhost(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1";
}

function isSsoFlow(value: unknown): value is SsoFlow {
	if (typeof value !== "object" || value === null) return false;
	const flow = value as Record<string, unknown>;
	return (
		typeof flow.state === "string" &&
		typeof flow.nonce === "string" &&
		typeof flow.verifier === "string" &&
		typeof flow.next === "string" &&
		typeof flow.providerId === "string" &&
		typeof flow.exp === "number"
	);
}

export async function setSsoFlowCookie(
	c: Context<AppBindings>,
	flow: SsoFlow,
): Promise<void> {
	const sealed = await encryptSecret(c.env, JSON.stringify(flow), FLOW_CONTEXT);
	const { hostname } = new URL(c.req.url);
	setCookie(c, SSO_COOKIE, sealed, {
		httpOnly: true,
		sameSite: "Lax",
		path: COOKIE_PATH,
		maxAge: SSO_FLOW_TTL_MS / 1000,
		secure: !isLocalhost(hostname),
	});
}

export async function readSsoFlowCookie(
	c: Context<AppBindings>,
	now: number,
): Promise<SsoFlow | null> {
	const raw = getCookie(c, SSO_COOKIE);
	if (!raw) return null;
	let plaintext: string;
	try {
		plaintext = await decryptSecret(c.env, raw, FLOW_CONTEXT);
	} catch {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(plaintext);
	} catch {
		return null;
	}
	if (!isSsoFlow(parsed)) return null;
	if (parsed.exp <= now) return null;
	return parsed;
}

export function clearSsoFlowCookie(c: Context<AppBindings>): void {
	const { hostname } = new URL(c.req.url);
	deleteCookie(c, SSO_COOKIE, {
		path: COOKIE_PATH,
		secure: !isLocalhost(hostname),
		sameSite: "Lax",
	});
}
