# Single sign-on (OIDC providers in Settings)

[Documentation index](README.md)

## Business rules and current behavior

Any standards-compliant OpenID Connect provider (Google Workspace, Microsoft Entra ID, Okta, Keycloak, Authentik, Zitadelle, …) can sign dashboard users in. There is no provider-specific code: Hookflare uses Authorization Code with PKCE, verifies the ID token, and never calls userinfo. Username/password login keeps working alongside SSO until an admin turns on SSO only (see below), and API tokens and webhook ingress and delivery keep working during a provider outage.

Admins (`users.manage`) manage any number of OIDC providers in Settings → SSO, without redeploying. Each provider has a display name (1–64 chars, unique), an issuer URL (unique, immutable after create; HTTPS, or HTTP only for `localhost`/`127.0.0.1`), a client ID (1–255 chars), a client secret (1–1024 chars, write-only; only a fingerprint is ever returned), and an enabled flag. The operator registers one redirect URI for all providers at each provider: `https://<host>/api/admin/v1/auth/sso/callback`.

Each provider has its own email allowlist (up to 1,000 addresses). Addresses are trimmed and lowercased, must contain `@`, be at most 254 characters, and match the [username rule](login.md#business-rules-and-current-behavior) (because an allowlisted address may become a username). Removing an address, disabling or deleting its provider, or unlinking a user cuts that path of access immediately: the affected users' sessions are deleted and their API tokens revoked in the same batch, and the live sign-in check fails their next session or token request when they have no password. Re-adding an address or re-enabling a provider revokes nothing and restores nothing. Disabling or deleting the only way the last admin can sign in is refused with `409 last_admin`.

The first sign-in of an allowlisted address with no matching user auto-creates a `viewer` user (`username` equals the email, no password, bound to the provider, subject, and email). Admins promote roles afterwards in the Users tab. The same person allowlisted on two providers gets one account, linked to whichever provider they used first; the other provider refuses with identity conflict until an admin unlinks.

A user can authenticate (session or API token) when enabled and either has a password while password login is allowed, or is bound to a provider that is enabled and whose allowlist still contains the user's binding email. Password login is allowed unless the `password_login` setting says `{"enabled":false}`; a missing or corrupt row counts as allowed. This live check runs in `findSessionActor` and `findTokenActor`. Setup is password only: `setup_required` is true while no user has a password or a stored SSO binding (not the live check), so disabling a provider never reopens setup. There is no SSO-based setup, no admin auto-creation from SSO, no role mapping, no group sync, no domain wildcards, no SAML/LDAP/SCIM, no single logout, and no SSO for API tokens.

The token exchange authenticates with `client_secret_basic`, form-urlencoding the client ID and secret before Base64 as RFC 6749 §2.3.1 requires, so secrets containing `+`, `%`, `:`, or non-ASCII characters work against spec-compliant providers.

Resolution order for a verified identity (`email_verified` is `true` or the string `"true"`, as some providers such as Amazon Cognito send it; non-empty email) at provider P:

1. If the email is not on P's allowlist, refuse `sso_not_allowed`.
2. If a user is bound to `(P, subject)`, sign in (refuse `sso_disabled_user` when disabled). The binding email is updated when the verified email changed, in the same batch as the session, with a `user.sso_email_changed` audit row (`provider_id`, `from`, `to`).
3. Else, if a user exists whose username equals the email and who has no SSO binding, bind to `(P, subject, email)` and sign in (disabled → `sso_disabled_user`). The bind and a `user.sso_linked` audit row (`provider_id`, `email`) are written in one batch; a bind that loses a race writes no audit row.
4. Else, if a user with that username exists but is bound elsewhere, refuse `sso_identity_conflict`. An admin resolves it with Unlink SSO, after which step 3 applies.
5. Else, create `username = email`, role `viewer`, no password, bound to `(P, subject, email)`; the user, the `user.onboarded` audit row (`via: sso`, `provider_id`), and the session are written in one batch, so concurrent first sign-ins create one user.

Error codes on `/login?sso_error=`: `sso_failed`, `sso_unavailable`, `sso_not_allowed`, `sso_disabled_user`, `sso_identity_conflict`. Only real protocol rejections map to `sso_failed`; network errors, non-JSON or HTML bodies, TLS/DNS failures, and unknown throws during discovery, JWKS, or token exchange map to `sso_unavailable`. A stored client secret that cannot be decrypted (for example after `SECRETS_KEY` changed) also maps to `sso_unavailable`; re-enter the secret in Settings → SSO.

Admin API (all `users.manage`) under `/sso-providers`: list providers with email and bound-user counts; create (secret required); patch name, client ID, client secret (omitted keeps the old one), and enabled (an issuer change is `400 invalid_request`); create, or a patch that changes the client secret, returns `503 secrets_key_unavailable` and writes nothing when `SECRETS_KEY` is missing or invalid; delete removes the provider, its allowlist, and clears every bound user's binding; allowlist list and replace (any invalid line rejects the whole request with `400` listing the bad lines; a replace that races another change to the same allowlist is `409 conflict` and writes nothing). Every mutation writes one audit row (`sso_provider.created|updated|deleted|emails_changed`, `user.sso_unlinked`); secrets appear only as fingerprints. Disabling, deleting, allowlist removal, and unlinking that would leave no proven admin fail with `409 last_admin`. Unlink SSO on a user clears the binding and is audited. `GET /auth/state` returns `sso_providers: [{ id, name }]` for enabled providers. `GET /me` returns `has_password` and `sso_provider_name` (nullable).

The dashboard Settings → SSO tab (visible with `users.manage`) lists name, issuer, enabled toggle, email and bound-user counts, with Add/Edit, Emails, and Delete actions; shows the callback URI with a copy button; and confirms deletes with the bound-user count. Errors appear inside the open dialog (or under the toggle) as plain copy, never as raw codes: `sso_provider_exists` reads "A provider with this name or issuer already exists.", `last_admin` reads "This would leave no admin able to sign in.", an allowlist `409 conflict` reads "The list changed in the meantime. Reload and try again.", `secrets_key_unavailable` tells the admin to set `SECRETS_KEY` and restart, a `400 invalid_request` on name, issuer, client ID, or client secret names that field and its rule (the issuer must be an `https://` URL, or `http://` only for localhost), and anything else reads "Could not save/update/delete … Try again." Reopening a dialog starts without the previous error. Settings → SSO opens with a separate Sign-in policy card above the providers card. It holds the SSO only switch with an On/Off badge and a hint for the current state ("Users can sign in with a password or SSO. Turn on to allow SSO sign-in only." or "Everyone signs in with SSO. Password sign-in and Change password are off."). Turning it on opens a "Turn on SSO only?" confirm dialog that states how many users without SSO will be signed out and have their API tokens revoked, or "No users will lose access." when that count is 0, and adds "You will be signed out too." when the policy reports `requester_keeps_access: false`; the switch is disabled with a warning "At least one admin must sign in with SSO first." until an SSO-capable admin exists. Turning it off applies immediately. A `409 conflict` from either direction reads "The sign-in policy changed in the meantime. Try again.", and every failed change refetches the policy so the retry uses the current version. When the policy cannot be loaded, the tab shows "Could not load the sign-in policy." instead of the switch. While the mode is on, Change password answers `403 password_login_disabled` with "Password sign-in is disabled. Use SSO." The login page hides the password form while the mode is on and keeps the SSO buttons, and the account menu hides Change password. The Users tab shows `SSO · <provider name> · <email>` when bound, with an Unlink SSO action. The login page shows one button per enabled provider above the password form. The setup page is password only.

SSO only (SSO-only mode) is a deployment-wide switch for admins (`users.manage`). It exists for organizations that want every dashboard and API credential to go through their identity provider, so MFA, password policy, offboarding, and sign-in audit live in one place. While it is on, the password branch of the sign-in check is off: users who have a password but no live SSO access can no longer authenticate by session or API token. Turning it on revokes the sessions and API tokens of every user who can no longer sign in, in the same batch as the setting write; this is permanent, and turning the switch back off restores nothing (those users sign in again and reissue tokens). Users with live SSO access, including their API tokens, are untouched. While the mode is on, `POST /auth/login` returns `403 password_login_disabled` (after the Origin and rate-limit checks, before any password hashing, and again if the mode was turned on while the password was being verified, since the session insert itself requires password login to be allowed), `POST /me/password` returns `403 password_login_disabled`, and setup stays password only. Turning the mode on is refused with `409 last_admin` when it would leave no admin able to sign in. If the identity provider is then unreachable, nobody can sign in through the dashboard; use the [break-glass procedure](runbook.md#account-lockout).

Policy API under `/sso-providers/policy` (`users.manage`): `GET` returns `{ password_login, updated_at, sso_admin_ready, password_only_users, requester_keeps_access }`, where `sso_admin_ready` says whether an enabled admin has live SSO access, `password_only_users` counts enabled users with a password and no live SSO access, and `requester_keeps_access` says whether the requesting user has live SSO access and so can still sign in while the mode is on. `PUT` returns the same shape, computed after the write (so `requester_keeps_access` is still reported for a requester whose session the change just revoked). `PUT` takes `{ password_login, version, reason? }`, where `version` is the `updated_at` last read. Sending the current value is a no-op that writes nothing. A stale `version` returns `409 conflict` and writes nothing, and a change that would leave no admin able to sign in returns `409 last_admin`. A change writes one `settings.updated` audit row with resource ID `password_login`.

## Design and interaction

`GET /api/admin/v1/auth/sso/:providerId/start` rate-limits per IP first, then loads the enabled provider (`404` otherwise; a client secret that cannot be decrypted redirects with `sso_unavailable`), discovers, stores `state`, `nonce`, PKCE verifier, `next`, and `providerId` in the sealed `hookflare_sso` cookie, and redirects. `GET /api/admin/v1/auth/sso/callback` uses one URI for all providers; the provider comes from the sealed cookie, and the ID token must carry that provider's issuer. If the provider was disabled or deleted between start and callback, the callback fails with `sso_failed`. Discovery and JWKS are cached per provider id and issuer. Token exchange and verification are unchanged except for per-provider config.

The client secret is sealed with `SECRETS_KEY` (`core/crypto.ts` `encryptSecret`/`decryptSecret`/`secretFingerprint`), AAD-bound to the provider id, following the alert-channels precedent. Mutations batch with redacted audit rows. Permissions are enforced per route with `requirePermission()`.

SSO-only mode is stored as the `settings` row `password_login` with value `{ "enabled": boolean }`; no migration was needed. It is read straight from D1 on every check, without the 30-second isolate cache used by other settings, because it is a security switch evaluated inside SQL. The condition is folded into `canSignInSql` (`core/db/credential.ts`) as `password_hash IS NOT NULL AND <password login allowed>`, where the SQL treats a missing or invalid-JSON row as allowed, matching the `readSetting` fallback, so a corrupt row never makes authentication queries throw. Because `findSessionActor`, `findTokenActor`, `provenAdminSql`, and `lastAdminGuardStmt` all build on `canSignInSql`, the mode is enforced on sessions, tokens, and every existing last-admin guard (provider disable and delete, allowlist removal, unlink, role change, user disable) without new code paths. A `PUT` that changes the value runs one batch: a settings-conflict guard on `version`, the upsert, session and token revocation for users matching `NOT canSignInSql` (only when turning password login off), `lastAdminGuardStmt`, and the audit row with a before/after diff of `enabled`. Shared request and response schemas live in `packages/shared/src/admin.ts`.

Two alternatives were rejected. An environment variable in `wrangler.jsonc` needs a redeploy and cannot be managed from the dashboard. A per-user SSO-only flag means more code, and every newly created user would be a potential gap.

## Ideas, boundaries, and open work

SAML, LDAP, SCIM, group/role sync, domain wildcards, multiple bindings per user, single logout, and SSO for API tokens are not current features. Microsoft Entra configurations that omit `email_verified` need a later trust option. Cloudflare Access JWT login stays a separate idea (see [login](login.md#ideas-boundaries-and-open-work)).

SSO-only mode has deliberate boundaries: there is no per-user SSO-only flag, no automatic fallback to passwords during an identity-provider outage (recovery is the break-glass procedure, which requires Cloudflare account access by design), and no change to setup. The mode must never silently downgrade to password login, and turning it off must never revive revoked sessions or tokens.

## Source and verification entry points

The files below define this behavior and its tests.

- [apps/gateway/src/core/db/schema.ts](../apps/gateway/src/core/db/schema.ts)
- [apps/gateway/src/core/db/credential.ts](../apps/gateway/src/core/db/credential.ts)
- [apps/gateway/src/core/db/sso-providers.ts](../apps/gateway/src/core/db/sso-providers.ts)
- [apps/gateway/src/core/db/sso.ts](../apps/gateway/src/core/db/sso.ts)
- [apps/gateway/src/core/sso-providers.ts](../apps/gateway/src/core/sso-providers.ts)
- [apps/gateway/src/admin/auth/oidc-config.ts](../apps/gateway/src/admin/auth/oidc-config.ts)
- [apps/gateway/src/admin/auth/oidc.ts](../apps/gateway/src/admin/auth/oidc.ts)
- [apps/gateway/src/admin/auth/sso-cookie.ts](../apps/gateway/src/admin/auth/sso-cookie.ts)
- [apps/gateway/src/admin/routes/sso.ts](../apps/gateway/src/admin/routes/sso.ts)
- [apps/gateway/src/admin/routes/sso-providers.ts](../apps/gateway/src/admin/routes/sso-providers.ts)
- [apps/gateway/src/admin/routes/sso-policy.ts](../apps/gateway/src/admin/routes/sso-policy.ts)
- [apps/gateway/src/admin/safe-next.ts](../apps/gateway/src/admin/safe-next.ts)
- [apps/gateway/src/admin/routes/auth.ts](../apps/gateway/src/admin/routes/auth.ts)
- [apps/gateway/src/admin/routes/me.ts](../apps/gateway/src/admin/routes/me.ts)
- [apps/dashboard/src/components/SsoButton.tsx](../apps/dashboard/src/components/SsoButton.tsx)
- [apps/dashboard/src/pages/settings/SsoTab.tsx](../apps/dashboard/src/pages/settings/SsoTab.tsx)
- [apps/dashboard/src/pages/settings/SsoPolicySwitch.tsx](../apps/dashboard/src/pages/settings/SsoPolicySwitch.tsx)
- [apps/dashboard/src/pages/settings/SsoProviderDialog.tsx](../apps/dashboard/src/pages/settings/SsoProviderDialog.tsx)
- [apps/dashboard/src/pages/settings/SsoAllowlistDialog.tsx](../apps/dashboard/src/pages/settings/SsoAllowlistDialog.tsx)
- [apps/gateway/tests/core/db/sso-providers.test.ts](../apps/gateway/tests/core/db/sso-providers.test.ts)
- [apps/gateway/tests/core/sso-providers.test.ts](../apps/gateway/tests/core/sso-providers.test.ts)
- [apps/gateway/tests/admin/auth/oidc-config.test.ts](../apps/gateway/tests/admin/auth/oidc-config.test.ts)
- [apps/gateway/tests/admin/auth/oidc.test.ts](../apps/gateway/tests/admin/auth/oidc.test.ts)
- [apps/gateway/tests/admin/auth/sso-cookie.test.ts](../apps/gateway/tests/admin/auth/sso-cookie.test.ts)
- [apps/gateway/tests/core/db/sso.test.ts](../apps/gateway/tests/core/db/sso.test.ts)
- [apps/gateway/tests/core/db/credential.test.ts](../apps/gateway/tests/core/db/credential.test.ts)
- [apps/gateway/tests/admin/routes/sso.test.ts](../apps/gateway/tests/admin/routes/sso.test.ts)
- [apps/gateway/tests/admin/routes/sso-providers.test.ts](../apps/gateway/tests/admin/routes/sso-providers.test.ts)
- [apps/gateway/tests/admin/safe-next.test.ts](../apps/gateway/tests/admin/safe-next.test.ts)
- [apps/dashboard/src/pages/LoginPage.tsx](../apps/dashboard/src/pages/LoginPage.tsx)
- [apps/dashboard/src/pages/SetupPage.tsx](../apps/dashboard/src/pages/SetupPage.tsx)
- [apps/dashboard/tests/pages/LoginPage.test.tsx](../apps/dashboard/tests/pages/LoginPage.test.tsx)
- [apps/dashboard/tests/pages/SetupPage.test.tsx](../apps/dashboard/tests/pages/SetupPage.test.tsx)
- [apps/dashboard/tests/components/SsoButton.test.tsx](../apps/dashboard/tests/components/SsoButton.test.tsx)
- [apps/dashboard/tests/pages/settings/SsoTab.test.tsx](../apps/dashboard/tests/pages/settings/SsoTab.test.tsx)
- [tools/fake-oidc/src/server.mjs](../tools/fake-oidc/src/server.mjs)
- [apps/dashboard/tests/e2e/sso.spec.ts](../apps/dashboard/tests/e2e/sso.spec.ts)
