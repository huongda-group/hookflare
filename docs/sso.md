# Single sign-on (OIDC)

[Documentation index](README.md)

## Business rules and current behavior

Any standards-compliant OpenID Connect provider (Google Workspace, Microsoft Entra ID, Okta, Keycloak, Authentik, Zitadel, …) can sign dashboard users in. There is no provider-specific code: Hookflare uses Authorization Code with PKCE, verifies the ID token, and never calls userinfo. Username/password login keeps working alongside SSO, and so do API tokens and webhook ingress and delivery during a provider outage.

SSO is configured per deployment through Worker vars and one secret:

| Name | Kind | Meaning |
| --- | --- | --- |
| `OIDC_ISSUER` | var | Issuer URL, compared verbatim with the discovery document and the ID token `iss` |
| `OIDC_CLIENT_ID` | var | Client ID registered at the provider |
| `OIDC_CLIENT_SECRET` | secret | Client secret (confidential client) |
| `OIDC_DISPLAY_NAME` | var | Button label, "Sign in with …". Defaults to `SSO` |
| `OIDC_ADMIN_EMAILS` | var | Comma-separated emails that become admins on first SSO sign-in |

SSO is on when the issuer, client ID, and client secret are all set, and off when none of them is. Any partial combination is a misconfiguration and fails closed with `500 internal_error`. The issuer and every endpoint it advertises must use HTTPS; plain HTTP is accepted only for `localhost` and `127.0.0.1`, so a local fake provider works in development and end-to-end tests. The operator registers the redirect URI `https://<host>/api/admin/v1/auth/sso/callback` at the provider.

Each user can hold a password, SSO access, or both. SSO access is an `sso_email` assigned by an admin. All email handling is trimmed and lowercased: `sso_email`, `OIDC_ADMIN_EMAILS`, the uniqueness check, and the verified provider email are all compared in that form. The first successful SSO sign-in **binds** the user to the provider's issuer and subject; later sign-ins match on that binding, never on email. A user bound under one issuer is never re-bound automatically, so switching providers cannot hand an account to whoever holds the email at the new provider.

Resolution order for a verified identity (`email_verified: true` with a non-empty email is required):

1. A user bound to this issuer and subject signs in, even if their provider email changed.
2. Otherwise, a user whose `sso_email` equals the verified email and who is not yet bound gets bound and signs in.
3. A user whose `sso_email` matches but is bound to a different subject or issuer is refused with an identity conflict; an admin resolves it by removing that user's SSO access and adding the same email again, which lets the next sign-in bind the new identity.
4. Otherwise, if the email is in `OIDC_ADMIN_EMAILS`, a new admin is created: the username is the lowercased email (it must fit the [username rule](login.md#business-rules-and-current-behavior)), SSO access is set, and the identity is bound. The user, the `user.onboarded` audit row (marked `via: sso`), and the session are written in one batch, so concurrent first sign-ins create a single admin. An existing username without SSO access is never converted.
5. Anything else is refused as not allowed. Disabled users are refused as disabled.

The instance counts as set up once any user has a password **or** an `sso_email`, so unsetting the OIDC variables never reopens setup over SSO users. While it is set up, password setup refuses requests. With `OIDC_ADMIN_EMAILS` holding at least one valid email, password setup closes entirely (`409 setup_via_sso`), even while the other OIDC variables are missing or invalid, so deploying the vars before the client secret never leaves setup open to anyone: the setup screen offers only SSO, and the first listed person to sign in becomes admin. If SSO is misconfigured at that point, the password form is refused and the setup screen says SSO is not configured correctly. Listed admin emails keep working after setup as a break-glass way to create an admin when no admin can sign in; they never change an existing user's role or state.

An admin can set, change, or remove a user's SSO email. Any change unbinds the old identity and, in the same batch as the update, signs the user out everywhere, revokes their API tokens, and audits `user.sso_changed`. An SSO email already used by another user is refused (`409 sso_email_taken`). A changed SSO email that would leave no proven admin is refused (`409 last_admin`). A proven admin is an enabled admin with a password **or** a bound SSO identity; an SSO email that was never used does not count. SSO-only users can own API tokens and use the dashboard normally; their account menu says they sign in with SSO instead of showing a password-change form, and an admin password reset can give them a password as well. The users table shows each user's SSO email and whether it is bound or waiting for its first sign-in.

A provider outage affects only the SSO button. Turning SSO off does not end existing SSO sessions; to cut someone's access immediately, disable the user. Hookflare logout ends only the Hookflare session. There is no self-registration, no domain-based provisioning, no group/role sync, and no SSO for API tokens.

## Design and interaction

When SSO is on, the login page shows **Sign in with ‹display name›** above the password form. The button navigates to `GET /api/admin/v1/auth/sso/start?next=<path>`, which discovers the provider, generates `state`, `nonce`, and a PKCE verifier, stores them with `next` in a short-lived (10 minute) HttpOnly `hookflare_sso` cookie sealed with `SECRETS_KEY`, and redirects to the provider. The cookie is `SameSite=Lax` so it survives the provider's redirect back; the session cookie stays `SameSite=Strict`. The start route is rate limited per IP with the login limiter.

The provider redirects to `GET /api/admin/v1/auth/sso/callback`. Hookflare checks the sealed cookie and `state`, exchanges the code with the PKCE verifier and the client secret (`client_secret_basic`), and verifies the ID token signature against the provider's keys (RS256 or ES256), its issuer, audience, expiry (60 seconds of tolerance), and nonce. Scopes are `openid email`. A normal sign-in creates a session and redirects to `next` when it is a safe same-origin dashboard path, otherwise to `/`. On any failure the user lands on `/login` with an error code and no session: sign-in failed, provider unavailable, account not allowed, account disabled, or identity conflict. Provider error text never reaches the URL or the page. The callback never deletes the browser's previous session row (the Strict cookie is not sent on the provider's redirect); that row expires through the normal idle limit.

`GET /api/admin/v1/auth/state` reports `sso: { display_name, setup_via_sso }`, or `sso: null` when SSO is off (older gateways omit the key, which the dashboard treats the same). While misconfigured, the state endpoint still answers `200` with `sso: null` and logs the misconfiguration; only the SSO routes fail closed.

## Ideas, boundaries, and open work

SAML, LDAP, SCIM, group/role sync from the provider, domain-based auto-provisioning, multiple providers in one deployment, single logout, and SSO for API tokens are not current features. Microsoft Entra configurations that omit `email_verified` need a later trust option. Cloudflare Access JWT login stays a separate idea (see [login](login.md#ideas-boundaries-and-open-work)).

## Source and verification entry points

The files below define this behavior and its tests.

- [apps/gateway/src/admin/auth/oidc-config.ts](../apps/gateway/src/admin/auth/oidc-config.ts)
- [apps/gateway/src/admin/auth/oidc.ts](../apps/gateway/src/admin/auth/oidc.ts)
- [apps/gateway/src/admin/auth/sso-cookie.ts](../apps/gateway/src/admin/auth/sso-cookie.ts)
- [apps/gateway/src/admin/routes/sso.ts](../apps/gateway/src/admin/routes/sso.ts)
- [apps/gateway/src/admin/safe-next.ts](../apps/gateway/src/admin/safe-next.ts)
- [apps/gateway/src/core/db/sso.ts](../apps/gateway/src/core/db/sso.ts)
- [apps/gateway/src/core/db/credential.ts](../apps/gateway/src/core/db/credential.ts)
- [apps/gateway/src/admin/routes/auth.ts](../apps/gateway/src/admin/routes/auth.ts)
- [apps/dashboard/src/components/SsoButton.tsx](../apps/dashboard/src/components/SsoButton.tsx)
- [apps/gateway/tests/admin/auth/oidc-config.test.ts](../apps/gateway/tests/admin/auth/oidc-config.test.ts)
- [apps/gateway/tests/admin/auth/oidc.test.ts](../apps/gateway/tests/admin/auth/oidc.test.ts)
- [apps/gateway/tests/admin/auth/sso-cookie.test.ts](../apps/gateway/tests/admin/auth/sso-cookie.test.ts)
- [apps/gateway/tests/core/db/sso.test.ts](../apps/gateway/tests/core/db/sso.test.ts)
- [apps/gateway/tests/core/db/credential.test.ts](../apps/gateway/tests/core/db/credential.test.ts)
- [apps/gateway/tests/admin/routes/sso.test.ts](../apps/gateway/tests/admin/routes/sso.test.ts)
- [apps/gateway/tests/admin/safe-next.test.ts](../apps/gateway/tests/admin/safe-next.test.ts)
- [apps/dashboard/src/pages/LoginPage.tsx](../apps/dashboard/src/pages/LoginPage.tsx)
- [apps/dashboard/src/pages/SetupPage.tsx](../apps/dashboard/src/pages/SetupPage.tsx)
- [apps/dashboard/tests/pages/LoginPage.test.tsx](../apps/dashboard/tests/pages/LoginPage.test.tsx)
- [apps/dashboard/tests/pages/SetupPage.test.tsx](../apps/dashboard/tests/pages/SetupPage.test.tsx)
- [apps/dashboard/tests/components/SsoButton.test.tsx](../apps/dashboard/tests/components/SsoButton.test.tsx)
- [tools/fake-oidc/src/server.mjs](../tools/fake-oidc/src/server.mjs)
- [apps/dashboard/tests/e2e/sso.spec.ts](../apps/dashboard/tests/e2e/sso.spec.ts)
