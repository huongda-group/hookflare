import { USERNAME_PATTERN } from "@hookflare/shared";
import { Hono } from "hono";
import type { AppBindings } from "../../app";
import { isUniqueViolation } from "../../core/db/errors";
import {
	bindSsoSubjectStmt,
	insertSsoSessionStmt,
	jitAdminStatements,
	resolveSsoUser,
} from "../../core/db/sso";
import {
	authorizationUrl,
	exchangeAndVerify,
	loadProvider,
	pkcePair,
} from "../auth/oidc";
import { oidcConfig } from "../auth/oidc-config";
import { randomToken, sha256Hex, timingSafeEqual } from "../auth/secrets";
import { setSessionCookie } from "../auth/session";
import {
	clearSsoFlowCookie,
	readSsoFlowCookie,
	SSO_FLOW_TTL_MS,
	setSsoFlowCookie,
} from "../auth/sso-cookie";
import { safeNext } from "../safe-next";

type SsoErrorCode =
	| "sso_failed"
	| "sso_unavailable"
	| "sso_not_provisioned"
	| "sso_disabled_user"
	| "sso_identity_conflict";

const bindingLocks = new Map<string, Promise<void>>();

async function withBindingLock<T>(
	email: string,
	work: () => Promise<T>,
): Promise<T> {
	const pending = bindingLocks.get(email) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const mine = pending.then(() => gate);
	bindingLocks.set(email, mine);
	await pending;
	try {
		return await work();
	} finally {
		release();
		if (bindingLocks.get(email) === mine) bindingLocks.delete(email);
	}
}

function callbackUri(url: string): string {
	return `${new URL(url).origin}/api/admin/v1/auth/sso/callback`;
}

export function ssoRoutes() {
	const routes = new Hono<AppBindings>();

	routes.get("/start", async (c) => {
		const config = oidcConfig(c.env);
		if (config.mode === "off") return c.json({ error: "not_found" }, 404);
		if (config.mode === "misconfigured") {
			return c.json({ error: "internal_error" }, 500);
		}
		const { success } = await c.env.LOGIN_LIMITER.limit({
			key: `ip:${c.req.header("cf-connecting-ip") ?? "unknown"}`,
		});
		if (!success) {
			return c.redirect("/login?sso_error=sso_failed", 302);
		}
		const provider = await loadProvider(
			c.var.deps.fetch,
			config,
			c.var.deps.now(),
		);
		if (!provider) {
			c.var.logger.warn("admin.sso_login_failed", {
				reason: "provider_unavailable",
			});
			return c.redirect("/login?sso_error=sso_unavailable", 302);
		}
		const state = randomToken();
		const nonce = randomToken();
		const { verifier, challenge } = await pkcePair();
		const now = c.var.deps.now();
		await setSsoFlowCookie(c, {
			state,
			nonce,
			verifier,
			next: safeNext(c.req.query("next")),
			exp: now + SSO_FLOW_TTL_MS,
		});
		return c.redirect(
			authorizationUrl(provider, config, {
				redirectUri: callbackUri(c.req.url),
				state,
				nonce,
				challenge,
			}),
			302,
		);
	});

	routes.get("/callback", async (c) => {
		const config = oidcConfig(c.env);
		if (config.mode === "off") return c.json({ error: "not_found" }, 404);
		if (config.mode === "misconfigured") {
			return c.json({ error: "internal_error" }, 500);
		}
		const fail = (code: SsoErrorCode, fields: Record<string, unknown>) => {
			c.var.logger.warn("admin.sso_login_failed", fields);
			clearSsoFlowCookie(c);
			return c.redirect(`/login?sso_error=${code}`, 302);
		};
		const { db, now } = c.var.deps;
		const at = now();
		const flow = await readSsoFlowCookie(c, at);
		const queryState = c.req.query("state");
		const code = c.req.query("code");
		if (
			!flow ||
			c.req.query("error") !== undefined ||
			!code ||
			!queryState ||
			!timingSafeEqual(queryState, flow.state)
		) {
			return fail("sso_failed", { reason: "invalid_flow" });
		}
		const provider = await loadProvider(c.var.deps.fetch, config, at);
		if (!provider) {
			return fail("sso_unavailable", { reason: "provider_unavailable" });
		}
		const verified = await exchangeAndVerify(
			c.var.deps.fetch,
			provider,
			config,
			{
				code,
				redirectUri: callbackUri(c.req.url),
				verifier: flow.verifier,
				nonce: flow.nonce,
				now: at,
			},
		);
		if (!verified.ok) {
			return verified.reason === "unavailable"
				? fail("sso_unavailable", { reason: "provider_unavailable" })
				: fail("sso_failed", { reason: "invalid_token" });
		}
		const succeed = async (username: string) => {
			const token = randomToken();
			const [inserted] = await db.batch([
				insertSsoSessionStmt(db, {
					idHash: await sha256Hex(token),
					username,
					issuer: config.issuer,
					subject: verified.subject,
					now: at,
				}),
			]);
			if (inserted.meta.changes === 0) {
				return fail("sso_failed", { username, reason: "binding_changed" });
			}
			clearSsoFlowCookie(c);
			setSessionCookie(c, token);
			c.var.logger.info("admin.sso_login_ok", { username });
			return c.redirect(safeNext(flow.next), 302);
		};
		const resolution = await resolveSsoUser(db, {
			issuer: config.issuer,
			subject: verified.subject,
			email: verified.email,
		});
		if (resolution.kind === "conflict") {
			return fail("sso_identity_conflict", {
				email: verified.email,
				reason: "identity_conflict",
			});
		}
		if (
			(resolution.kind === "bound" || resolution.kind === "bindable") &&
			resolution.user.disabledAt !== null
		) {
			return fail("sso_disabled_user", {
				email: verified.email,
				reason: "disabled",
			});
		}
		if (resolution.kind === "bound") {
			return succeed(resolution.user.username);
		}
		if (resolution.kind === "bindable") {
			return withBindingLock(verified.email, async () => {
				await db.batch([
					bindSsoSubjectStmt(db, {
						username: resolution.user.username,
						email: verified.email,
						issuer: config.issuer,
						subject: verified.subject,
						now: at,
					}),
				]);
				const after = await resolveSsoUser(db, {
					issuer: config.issuer,
					subject: verified.subject,
					email: verified.email,
				});
				if (after.kind === "bound") return succeed(after.user.username);
				if (after.kind === "conflict") {
					return fail("sso_identity_conflict", {
						email: verified.email,
						reason: "identity_conflict",
					});
				}
				return fail("sso_not_provisioned", {
					email: verified.email,
					reason: "binding_changed",
				});
			});
		}
		if (!config.adminEmails.has(verified.email)) {
			return fail("sso_not_provisioned", {
				email: verified.email,
				reason: "not_provisioned",
			});
		}
		if (!USERNAME_PATTERN.test(verified.email)) {
			return fail("sso_not_provisioned", {
				email: verified.email,
				reason: "admin_email_invalid_username",
			});
		}
		const token = randomToken();
		const idHash = await sha256Hex(token);
		let changed: number | null = null;
		try {
			const [inserted] = await db.batch(
				jitAdminStatements(db, {
					email: verified.email,
					issuer: config.issuer,
					subject: verified.subject,
					now: at,
					idHash,
				}),
			);
			changed = inserted.meta.changes;
		} catch (err) {
			if (!isUniqueViolation(err)) throw err;
		}
		if (changed === 0 || changed === null) {
			const retry = await resolveSsoUser(db, {
				issuer: config.issuer,
				subject: verified.subject,
				email: verified.email,
			});
			if (retry.kind === "bound") return succeed(retry.user.username);
			return fail("sso_not_provisioned", {
				email: verified.email,
				reason: "username_taken",
			});
		}
		clearSsoFlowCookie(c);
		setSessionCookie(c, token);
		c.var.logger.info("admin.sso_login_ok", { username: verified.email });
		return c.redirect(safeNext(flow.next), 302);
	});

	return routes;
}
