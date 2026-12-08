# SSO providers managed in Settings — design

Status: proposed, awaiting approval. Supersedes the env-var OIDC design already implemented on branch `f/sso` (not yet merged to `main`).

## Intent

Operators must be able to add, edit, and remove **multiple** OpenID Connect providers from the dashboard (Settings) without redeploying, and decide per provider exactly which email addresses may sign in. The current branch hardcodes one provider through Worker vars (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_DISPLAY_NAME`, `OIDC_ADMIN_EMAILS`) and assigns SSO per user through `sso_email`; that is not what the user wanted.

## Goals

- Admins manage any number of OIDC providers in a new Settings tab: display name, issuer, client ID, client secret, enabled.
- Each provider has its own **email allowlist**. Only a verified email on that provider's list can sign in through that provider.
- The first sign-in of an allowlisted email with no matching user **auto-creates a `viewer`** user. Admins promote roles afterwards in the Users tab.
- Removing an email from the allowlist, or disabling/deleting the provider, cuts that path of access **immediately** (sessions and API tokens stop working on the next request for users who have no password).
- The login page shows one "Sign in with ‹name›" button per enabled provider.

## Non-goals

- SSO-based instance setup or admin bootstrap. **Initial setup is password only.** `OIDC_ADMIN_EMAILS`, `setup_via_sso`, and JIT admin creation are removed.
- Role mapping from provider claims, group sync, domain wildcards in the allowlist, SAML/LDAP/SCIM, single logout, SSO for API tokens.
- Any OIDC configuration through Worker vars. All `OIDC_*` vars and the `OIDC_CLIENT_SECRET` secret are removed.

## Anti-goals

- A weak provider must never be able to take over an account meant for another provider just because it verifies the same email.
- The client secret must never be returned by any API or written to logs or audit diffs.
- Removing access must not depend on a cache expiring.

## Constraints (from the repo)

- Follow the alert-channels precedent: own table, own routes, secret sealed with `SECRETS_KEY` (`core/crypto.ts` `encryptSecret`/`decryptSecret`/`secretFingerprint`), only a fingerprint returned.
- Mutations batch with redacted audit rows; permissions per route with `requirePermission()`.
- `ingress/` must not import from `admin/`.
- Migration `0001_old_sleepwalker.sql` exists only on `f/sso`, not on `main`, and the user confirmed it was never applied to any remote D1. Delete it (and its snapshot/journal entry) and regenerate one fresh migration from the new schema with `pnpm db:generate`; never hand-edit generated SQL.
- 100% coverage, no code comments, docs updated in the same change (`docs/sso.md`, `docs/users.md`, `docs/login.md`, `docs/settings.md`, `docs/runbook.md`, README if setup/env changes, and the public HĐG page per AGENTS.md).

## Approaches considered

1. **Dedicated tables + CRUD routes (chosen).** `sso_providers` and `sso_allowed_emails` tables, routes under `/api/admin/v1/sso-providers`. Matches alert channels; allowlist lookups are indexed queries; allowlist changes take effect immediately.
2. **A `sso_providers` section in the `settings` row.** Reuses PATCH/version/audit, but stores secrets inside JSON that must be masked on every read, rewrites the whole blob per email change, and is subject to the 30 s isolate cache, so removing an email would not take effect immediately. `docs/settings.md` also excludes arbitrary runtime config from the settings API.
3. **Keep providers in env vars, only the allowlist in the UI.** Rejected: contradicts the reason for the change.

The user picked approach 1.

## Design

### Data model

`sso_providers`

| column | notes |
| --- | --- |
| `id` | `newId("ssp", at)` |
| `name` | display name, 1–64 chars, unique |
| `issuer` | HTTPS URL (HTTP only for `localhost`/`127.0.0.1`), unique, **immutable after create** |
| `client_id` | 1–255 chars |
| `client_secret_enc` | sealed with `SECRETS_KEY`, AAD bound to the provider id |
| `client_secret_fingerprint` | returned to the API instead of the secret |
| `enabled` | boolean |
| `created_at`, `updated_at` | |

`sso_allowed_emails`: `provider_id`, `email` (trimmed, lowercased, ≤ 254, contains `@`, and must match `USERNAME_PATTERN` because it may become a username), `created_at`. Primary key `(provider_id, email)`. Cap: 1,000 emails per provider.

`users` (replacing the branch's `sso_email`/`sso_issuer`/`sso_subject`): `sso_provider_id`, `sso_subject`, `sso_email` (the allowlisted email the binding was made with; display and allowlist check). Unique index on `(sso_provider_id, sso_subject)`. No unique index on `sso_email` alone.

Issuer is immutable because subjects are only unique per issuer; changing it would silently re-point every binding. To move to a new issuer, create a new provider.

### Who can sign in (`canSignInSql`)

A user can authenticate (session or API token) when enabled and either:

- `password_hash IS NOT NULL`, or
- bound to a provider that is **enabled** and whose allowlist still contains the user's `sso_email`.

This predicate is evaluated live in `findSessionActor` and `findTokenActor` as defense in depth. A "proven admin" (last-admin guard) uses the same definition restricted to enabled admins.

**Removing access also revokes (builder-check call).** Every mutation that removes SSO access deletes the affected users' sessions and revokes their API tokens in the same batch, regardless of whether they also have a password. This matches the branch's existing behavior for SSO changes and means restoring access never resurrects old sessions or tokens. The mutations are: allowlist PUT (users bound to this provider whose `sso_email` was removed), provider disable and delete (every user bound to the provider), and Unlink SSO (that user). Re-enabling a provider or re-adding an email revokes nothing and restores nothing.

`setup_required` is true while no user has a password or a stored SSO binding (not the live check), so disabling a provider never reopens unauthenticated setup. Password setup is the only setup path.

**Break-glass recovery (builder-check call).** With `OIDC_ADMIN_EMAILS` gone, recovery when no admin can sign in is the existing runbook procedure that writes a password hash onto an admin row through a SQL file; the runbook sections about adding admin emails and redeploying, and about clearing SSO access with SQL when the provider is gone, are replaced by that one procedure. Once an admin is back in, they fix providers in the dashboard.

### Sign-in flow

- `GET /api/admin/v1/auth/sso/:providerId/start?next=…` — loads the enabled provider (404 otherwise), rate-limits per IP, discovers, stores `state`, `nonce`, PKCE verifier, `next`, and **`provider_id`** in the sealed `hookflare_sso` cookie, redirects.
- `GET /api/admin/v1/auth/sso/callback` — **one callback URI for all providers** (`https://<host>/api/admin/v1/auth/sso/callback`); the provider comes from the sealed cookie, and the ID token must carry that provider's issuer. If the provider was disabled or deleted between start and callback, the callback fails with `sso_failed`. Token exchange and verification are unchanged from the branch.
- Discovery/JWKS cache is keyed by provider id **and** issuer, so editing client credentials needs no cache purge and a deleted provider's cache entry is never read again.

Resolution for a verified identity (`email_verified: true`, non-empty email) at provider P:

1. If the email is not on P's allowlist → refuse `sso_not_allowed`.
2. If a user is bound to `(P, subject)` → sign in (refuse `sso_disabled_user` if disabled). The binding's `sso_email` is updated to the current verified email if it changed (it is allowlisted by step 1).
3. Else, if a user exists whose `username` equals the email and who has no SSO binding → bind to `(P, subject, email)` and sign in (disabled → `sso_disabled_user`). This is how an admin links an existing password user: allowlist an email equal to their username.
4. Else, if a user with that username exists but is bound elsewhere (another provider or another subject) → refuse `sso_identity_conflict`. An admin resolves it with **Unlink SSO** in the Users tab, after which step 3 applies.
5. Else → create user `username = email`, role `viewer`, no password, bound to `(P, subject, email)`; the user, the `user.onboarded` audit row (`via: sso`, `provider_id`), and the session are written in one batch so concurrent first sign-ins create one user.

Consequence: the same person allowlisted on two providers gets one account, linked to whichever provider they used first; the other provider refuses with `sso_identity_conflict` until an admin unlinks.

Error codes on `/login?sso_error=`: `sso_failed`, `sso_unavailable`, `sso_not_allowed`, `sso_disabled_user`, `sso_identity_conflict`.

### Admin API (all `users.manage`)

Providers grant access and create users, so they sit under `users.manage`, not `settings.manage`.

- `GET /sso-providers` → `{ data: Provider[] }`; `Provider` = id, name, issuer, client_id, client_secret_fingerprint, enabled, allowed_email_count, bound_user_count, created_at, updated_at.
- `POST /sso-providers` → create (secret required).
- `PATCH /sso-providers/:id` → name, client_id, client_secret (optional; omitted keeps the old one), enabled. A different issuer is `400 invalid_request`.
- `DELETE /sso-providers/:id` → deletes the provider and its allowlist and clears `sso_provider_id`/`sso_subject`/`sso_email` of every bound user, in one batch.
- `GET /sso-providers/:id/emails` → list.
- `PUT /sso-providers/:id/emails` → replace the whole list (the dashboard edits it as a textarea, one email per line). Any invalid line rejects the request with `400` listing the bad lines; nothing is written.
- Disable, delete, and allowlist changes that would leave no proven admin → `409 last_admin`, nothing written.
- Each mutation writes one audit row: `sso_provider.created|updated|deleted`, `sso_provider.emails_changed` (diff = added/removed emails). Secrets appear only as fingerprints.
- Unlink SSO on a user clears the binding; audited `user.sso_unlinked`; same last-admin guard.
- `GET /auth/state` returns `sso_providers: [{ id, name }]` for enabled providers (empty array when none); `sso` / `setup_via_sso` are removed.
- `GET /me` keeps `has_password` and returns `sso_provider_name` (nullable) instead of `sso_email`.

### Dashboard

- **Settings → SSO tab** (visible with `users.manage`): provider list (name, issuer, enabled toggle, email count, bound users), Add/Edit dialog (name, issuer read-only on edit, client ID, client secret write-only with "leave empty to keep"), the redirect URI shown with a copy button, a per-provider allowlist textarea with Save, and Delete with a confirmation naming how many users are bound.
- **Users tab**: the SSO email editing from the branch is removed. A read-only column shows "‹provider name› · email" when bound, plus an **Unlink SSO** action.
- **Login page**: one button per enabled provider above the password form. **Setup page**: password only.

### Removals from the branch

`oidc-config.ts` env parsing, `OIDC_*` vars in both wrangler configs and `worker-configuration.d.ts` (regenerate with `pnpm cf-typegen`), `OIDC_CLIENT_SECRET` in `AppEnv`, `setup_via_sso`, `jitAdminStatements`, per-user `sso_email` create/patch, `sso_email_taken`, `user.sso_changed`, and the matching tests and docs. `normalizeEmail` and `isAllowedOidcUrl` stay.

## Left to the builder

- Exact zod schemas, column types, and naming of the new audit actions within the existing `AuditAction` union style.
- Whether unlink is its own route or a `PATCH /users/:username` field.
- Dashboard component split and copy.
- The e2e test updates (`tools/fake-oidc`, `tests/e2e/sso.spec.ts`): at minimum create a provider through the API, allowlist an email, sign in, and see the auto-created viewer.
