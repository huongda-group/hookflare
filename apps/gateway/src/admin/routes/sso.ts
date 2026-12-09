import { Hono } from "hono";
import type { AppBindings } from "../../app";
import {
	changeSsoEmailStatements,
	insertSsoSessionStmt,
	linkSsoStatements,
	provisionViewerStatements,
	resolveSsoUser,
} from "../../core/db/sso";
import { isEmailAllowed } from "../../core/db/sso-providers";
import { loadEnabledProviderResult } from "../../core/sso-providers";
import {
	authorizationUrl,
	exchangeAndVerify,
	loadProvider,
	pkcePair,
} from "../auth/oidc";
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
	| "sso_not_allowed"
	| "sso_disabled_user"
	| "sso_identity_conflict";

function callbackUri(url: string): string {
	return `${new URL(url).origin}/api/admin/v1/auth/sso/callback`;
}

export function ssoRoutes() {
	const routes = new Hono<AppBindings>();

	routes.get("/:providerId/start", async (c) => {
		const { success } = await c.env.LOGIN_LIMITER.limit({
			key: `ip:${c.req.header("cf-connecting-ip") ?? "unknown"}`,
		});
		if (!success) {
			return c.redirect("/login?sso_error=sso_failed", 302);
		}
		const loaded = await loadEnabledProviderResult(
			c.var.deps.db,
			c.var.deps.env,
			c.req.param("providerId"),
		);
		if (loaded.kind === "missing") return c.json({ error: "not_found" }, 404);
		if (loaded.kind === "broken") {
			c.var.logger.warn("admin.sso_login_failed", {
				reason: "provider_secret_unreadable",
			});
			return c.redirect("/login?sso_error=sso_unavailable", 302);
		}
		const { config } = loaded;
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
			providerId: config.providerId,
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
		const loaded = await loadEnabledProviderResult(
			db,
			c.var.deps.env,
			flow.providerId,
		);
		if (loaded.kind === "missing") {
			return fail("sso_failed", { reason: "provider_gone" });
		}
		if (loaded.kind === "broken") {
			return fail("sso_unavailable", { reason: "provider_secret_unreadable" });
		}
		const { config } = loaded;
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
		if (!(await isEmailAllowed(db, config.providerId, verified.email))) {
			return fail("sso_not_allowed", {
				email: verified.email,
				reason: "not_allowed",
			});
		}
		const succeed = async (username: string) => {
			const token = randomToken();
			const [inserted] = await db.batch([
				insertSsoSessionStmt(db, {
					idHash: await sha256Hex(token),
					username,
					providerId: config.providerId,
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
		const succeedBound = async (
			username: string,
			currentEmail: string | null,
		) => {
			const token = randomToken();
			const idHash = await sha256Hex(token);
			if (currentEmail !== verified.email) {
				const [, , inserted] = await db.batch([
					...changeSsoEmailStatements(db, {
						username,
						providerId: config.providerId,
						from: currentEmail,
						to: verified.email,
						now: at,
					}),
					insertSsoSessionStmt(db, {
						idHash,
						username,
						providerId: config.providerId,
						subject: verified.subject,
						now: at,
					}),
				]);
				if (inserted.meta.changes === 0) {
					return fail("sso_failed", { username, reason: "binding_changed" });
				}
			} else {
				return succeed(username);
			}
			clearSsoFlowCookie(c);
			setSessionCookie(c, token);
			c.var.logger.info("admin.sso_login_ok", { username });
			return c.redirect(safeNext(flow.next), 302);
		};
		const resolution = await resolveSsoUser(db, {
			providerId: config.providerId,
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
			(resolution.kind === "bound" || resolution.kind === "linkable") &&
			resolution.user.disabledAt !== null
		) {
			return fail("sso_disabled_user", {
				email: verified.email,
				reason: "disabled",
			});
		}
		if (resolution.kind === "bound") {
			return succeedBound(resolution.user.username, resolution.user.ssoEmail);
		}
		if (resolution.kind === "linkable") {
			const [bound] = await db.batch([
				...linkSsoStatements(db, {
					username: resolution.user.username,
					providerId: config.providerId,
					subject: verified.subject,
					email: verified.email,
					now: at,
				}),
			]);
			if (bound.length === 0) {
				const retry = await resolveSsoUser(db, {
					providerId: config.providerId,
					subject: verified.subject,
					email: verified.email,
				});
				if (retry.kind === "bound") return succeed(retry.user.username);
				return fail("sso_identity_conflict", {
					email: verified.email,
					reason: "identity_conflict",
				});
			}
			return succeed(resolution.user.username);
		}
		const token = randomToken();
		const idHash = await sha256Hex(token);
		const [inserted] = await db.batch(
			provisionViewerStatements(db, {
				email: verified.email,
				providerId: config.providerId,
				subject: verified.subject,
				now: at,
				idHash,
			}),
		);
		if (inserted.meta.changes === 0) {
			const retry = await resolveSsoUser(db, {
				providerId: config.providerId,
				subject: verified.subject,
				email: verified.email,
			});
			if (retry.kind === "bound") return succeed(retry.user.username);
			if (retry.kind === "linkable") {
				const [bound] = await db.batch([
					...linkSsoStatements(db, {
						username: retry.user.username,
						providerId: config.providerId,
						subject: verified.subject,
						email: verified.email,
						now: at,
					}),
				]);
				if (bound.length > 0) return succeed(retry.user.username);
			}
			return fail("sso_identity_conflict", {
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
