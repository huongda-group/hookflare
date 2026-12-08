# SSO Providers in Settings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the env-var single-provider OIDC login on branch `f/sso` with any number of OIDC providers managed in Settings, each with its own email allowlist, auto-provisioning `viewer` users on first sign-in.

**Architecture:** Two new D1 tables (`sso_providers`, `sso_allowed_emails`) with admin CRUD routes modeled on alert channels (secret sealed with `SECRETS_KEY`, only a fingerprint returned). Users bind to `(sso_provider_id, sso_subject)`. Whether an SSO user can authenticate is a live SQL predicate (provider enabled and email still allowlisted); every access-removing mutation also revokes sessions and API tokens in the same batch, with a post-condition guard statement that rolls the batch back if no proven admin would remain.

**Tech Stack:** Cloudflare Workers, Hono, Drizzle ORM on D1, zod (`packages/shared`), `jose`, React + TanStack Query/Router + Tailwind (dashboard), Vitest (`@cloudflare/vitest-pool-workers`), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-08-sso-providers-settings-design.md` (read it before Task 1).

## Global Constraints

- Work directly on branch `f/sso` in the current checkout. No git worktrees.
- Zero code comments of any kind in `apps/`, `packages/`, `scripts/`, `tools/` (see `AGENTS.md` §1–3).
- CI enforces 100% lines/branches/functions/statements: every new branch needs a test. Run `pnpm test:coverage` before the final commit.
- Never hand-edit files in `apps/gateway/migrations/`; only delete branch-only `0001` artifacts and regenerate with `pnpm db:generate`.
- Regenerate `apps/gateway/worker-configuration.d.ts` only with `pnpm cf-typegen` and with no local `.dev.vars` present.
- Commit messages: Conventional Commits, no mention of Claude/Anthropic, no `Co-Authored-By`. Never stage `CLAUDE.md`, `CLAUDE.local.md`, `.claude/**`; check `git diff --cached --name-only` before each commit.
- Emails are always `trim().toLowerCase()`; allowlisted emails must contain `@`, be ≤ 254 chars, and match `USERNAME_PATTERN` (`/^[a-z0-9][a-z0-9._@+-]{2,63}$/`).
- Allowlist cap: 1,000 emails per provider. Provider `name` 1–64 chars, unique. `client_id` 1–255 chars. `client_secret` 1–1024 chars. Issuer must pass `isAllowedOidcUrl` (HTTPS, or HTTP on `localhost`/`127.0.0.1`), unique, immutable after create.
- D1 limits bound parameters per statement (100). Pass email lists as one JSON string and expand with `json_each(?)`; never spread an email array into `inArray`.
- Secret AAD context: `sso_provider:<id>`. Fingerprint: `secretFingerprint(clientSecret)`.
- Audit diffs must never contain the client secret. Use the key `fingerprint` (the key names `secret`, `token`, `password` are auto-redacted by `redactDiff`).
- All SSO admin routes require `users.manage`.
- Callback URI shown to operators: `https://<host>/api/admin/v1/auth/sso/callback`.
- Login error codes: `sso_failed`, `sso_unavailable`, `sso_not_allowed`, `sso_disabled_user`, `sso_identity_conflict`.
- Tests: never delete, skip, or loosen an assertion to make a test pass. The only tests you may delete are the ones a task names (branch `sso_email`, `setup_via_sso`, `jitAdmin`, `SsoAccessDialog`); every other old case (revocation, disabled user, concurrent first sign-in, rate limit, cookie tampering, `next` sanitizing) is re-expressed against the new API, not dropped. Before each commit, `grep -rn` every test suite (gateway, dashboard, e2e) for the API you changed.
- Run `pnpm --filter <workspace> exec tsc --noEmit` in every workspace you touched before each commit.
- No module-level maps or locks for correctness (Workers isolates share no memory); concurrency is handled by conditional SQL in one batch plus a re-read.
- Do not add coverage-ignore directives for new branches; test them or restructure.

## Review Focus

1. **Allowlist entry removed while the user is signed in** → the very next request with their session or API token gets `401`, even if a re-add happens later (no resurrection). Pinned in Task 7 (`emails PUT revokes removed users' sessions and tokens`) and Task 2 (`live predicate`).
2. **Disabling or deleting the only provider a sole admin uses** → `409 last_admin`, nothing written, provider still enabled. Pinned in Task 7.
3. **Same email allowlisted on two providers** → first provider used creates the account; the second returns `sso_identity_conflict`; after Unlink SSO the second provider links to the same account. Pinned in Task 5.
4. **Provider disabled between `/start` and `/callback`** → callback redirects to `/login?sso_error=sso_failed`, no session. Pinned in Task 5.
5. **Allowlist textarea with blank lines, duplicates, mixed case, and one invalid line** → `400` with `invalid: ["<line>"]`, nothing written; the valid variant normalizes, dedupes, and drops blanks. Pinned in Task 3 (`normalizeAllowlist`) and Task 7.

---

## File Structure

Gateway:
- `apps/gateway/src/core/db/schema.ts` — modify: new tables, reshaped `users` SSO columns.
- `apps/gateway/src/core/db/credential.ts` — modify: live `canSignInSql`, `provenAdminSql`, `setupDoneSql`, `lastAdminGuardStmt`, `revokeUsersAccessStmts`.
- `apps/gateway/src/core/db/errors.ts` — modify: `isLastAdminGuardViolation`.
- `apps/gateway/src/core/sso-providers.ts` — create: seal/open client secret, `loadEnabledProvider`.
- `apps/gateway/src/core/db/sso-providers.ts` — create: provider and allowlist queries.
- `apps/gateway/src/core/db/sso.ts` — rewrite: sign-in resolution and statements.
- `apps/gateway/src/admin/auth/oidc-config.ts` — shrink to `normalizeEmail` and `OidcClientConfig` type.
- `apps/gateway/src/admin/auth/oidc.ts`, `sso-cookie.ts` — modify.
- `apps/gateway/src/admin/routes/sso.ts` — rewrite (start/callback).
- `apps/gateway/src/admin/routes/sso-providers.ts` — create (admin CRUD + allowlist).
- `apps/gateway/src/admin/routes/users.ts`, `auth.ts`, `me.ts`, `admin/router.ts`, `core/audit.ts` — modify.
- `apps/gateway/src/env.ts`, `wrangler.jsonc`, `wrangler.staging.jsonc`, `worker-configuration.d.ts` — remove OIDC vars.

Shared: `packages/shared/src/admin.ts` — SSO schemas/types, `isAllowedOidcUrl`, `normalizeAllowlist`.

Dashboard:
- `apps/dashboard/src/lib/queries/sso-providers.ts` — create.
- `apps/dashboard/src/pages/settings/SsoTab.tsx`, `SsoProviderDialog.tsx`, `SsoAllowlistDialog.tsx` — create.
- `apps/dashboard/src/pages/SettingsPage.tsx`, `LoginPage.tsx`, `SetupPage.tsx`, `settings/UsersTab.tsx`, `components/SsoButton.tsx`, `components/AppShell.tsx` — modify.

E2E: `apps/dashboard/playwright.config.ts`, `apps/dashboard/tests/e2e/sso.spec.ts`.

Docs: `docs/sso.md`, `docs/users.md`, `docs/login.md`, `docs/settings.md`, `docs/audit.md`, `docs/runbook.md`, `README.md`, `../com/app/routes/opensource-hookflare.tsx`, `../com/tests/hookflare-page.test.ts`, `../com/docs/open-source.md`.

---

### Task 1: Schema and regenerated migration

**Files:**
- Modify: `apps/gateway/src/core/db/schema.ts` (users table ~L292–311; add new tables after `alertChannels`)
- Delete: `apps/gateway/migrations/0001_old_sleepwalker.sql`, `apps/gateway/migrations/meta/0001_snapshot.json`, the `0001` entry in `apps/gateway/migrations/meta/_journal.json`
- Generate: new `apps/gateway/migrations/0001_*.sql` + snapshot
- Test: `apps/gateway/tests/migrations.test.ts`

**Interfaces:**
- Produces (Drizzle tables, exported from `schema.ts`):
  - `ssoProviders` (`sso_providers`): `id text PK`, `name text notNull`, `issuer text notNull`, `clientId text("client_id") notNull`, `clientSecretEnc text("client_secret_enc") notNull`, `clientSecretFingerprint text("client_secret_fingerprint") notNull`, `enabled integer boolean notNull default true`, `createdAt`, `updatedAt`. Unique indexes `sso_providers_name_uq(name)`, `sso_providers_issuer_uq(issuer)`.
  - `ssoAllowedEmails` (`sso_allowed_emails`): `providerId text("provider_id") notNull references ssoProviders.id`, `email text notNull`, `createdAt notNull`; primary key `(provider_id, email)`; index `sso_allowed_emails_email_idx(email)`.
  - `users` gains `ssoProviderId text("sso_provider_id")`, `ssoSubject text("sso_subject")`, `ssoEmail text("sso_email")` (all nullable); drops `ssoIssuer`; unique index `users_sso_identity_uq(sso_provider_id, sso_subject)`; **no** unique index on `sso_email`.
  - Types `SsoProviderRow`, `SsoAllowedEmailRow` via `$inferSelect`.

- [ ] **Step 1: Update `migrations.test.ts`.** Expected migration list stays `["0000_baseline.sql", "<new 0001 name>"]` (fill in after Step 3). Add tests:
  - `columns("users")` contains `sso_provider_id`, `sso_subject`, `sso_email` and not `sso_issuer`.
  - `columns("sso_providers")` equals `["id","name","issuer","client_id","client_secret_enc","client_secret_fingerprint","enabled","created_at","updated_at"]`.
  - `indexNames("users")` contains `users_sso_identity_uq` and not `users_sso_email_uq`.
  - `indexNames("sso_providers")` contains `sso_providers_issuer_uq` and `sso_providers_name_uq`.
- [ ] **Step 2: Delete the branch-only `0001` SQL, snapshot, and journal entry; edit `schema.ts` as above.**
- [ ] **Step 3: Run `pnpm db:generate`.** Expected: exactly one new `0001_*.sql` creating both tables, altering `users`, and creating the indexes.
- [ ] **Step 4: Put the generated filename into the Step 1 test; run** `pnpm --filter gateway exec vitest run tests/migrations.test.ts`. Expected: PASS. Other gateway tests may fail to compile until Tasks 2–9; that is expected.
- [ ] **Step 5: Run** `node scripts/check-migrations.mjs --base main`. Expected: no unsafe-migration findings.
- [ ] **Step 6: Commit** `feat(db): add SSO provider and allowlist tables`.

---

### Task 2: Live sign-in predicates, revocation, and last-admin guard

**Files:**
- Modify: `apps/gateway/src/core/db/credential.ts`, `apps/gateway/src/core/db/errors.ts`
- Modify callers only where names change: `core/db/sessions.ts`, `core/db/api-tokens.ts`, `core/db/users.ts`, `admin/routes/auth.ts` (setup statements)
- Test: `apps/gateway/tests/core/db/credential.test.ts`

**Interfaces:**
- Produces:
  - `canSignInSql: SQL` — evaluated in a query over `users` (unqualified column names, as today):
    ```sql
    (password_hash IS NOT NULL OR (sso_subject IS NOT NULL AND EXISTS (
      SELECT 1 FROM sso_providers p JOIN sso_allowed_emails a ON a.provider_id = p.id
      WHERE p.id = users.sso_provider_id AND p.enabled = 1 AND a.email = users.sso_email)))
    ```
  - `provenAdminSql: SQL` — `(role = 'admin' AND disabled_at IS NULL AND ${canSignInSql})`.
  - `setupDoneSql: SQL` — `(password_hash IS NOT NULL OR sso_subject IS NOT NULL)`; used by `/auth/state` `setup_required` and by setup statements in place of `canSignInSql`.
  - `canSignIn(row)` is deleted (no caller remains after Task 8); remove its test.
  - `lastAdminGuardStmt(db: Db)` — `INSERT INTO settings (key, value_json, updated_at) SELECT '__last_admin_guard__', NULL, 0 WHERE NOT EXISTS (SELECT 1 FROM users WHERE ${provenAdminSql})`. Always placed **last** in a batch; it fails the whole batch with a NOT NULL violation when no proven admin would remain (same technique as the settings route's `__settings_conflict__` guard).
  - `isLastAdminGuardViolation(err: unknown): boolean` in `errors.ts` — true when any message in the cause chain contains `NOT NULL constraint failed: settings.value_json`.
  - `revokeUsersAccessStmts(db: Db, a: { usersWhere: SQL; now: number })` — returns `[deleteSessions, revokeTokens]`: deletes `sessions` and sets `api_tokens.revoked_at = now` (where `revoked_at IS NULL`) for `username IN (SELECT username FROM users WHERE ${usersWhere})`. Callers must place these **before** any statement that changes the binding used in `usersWhere`.

- [ ] **Step 1: Write failing tests in `credential.test.ts`:**
  - `live predicate`: seed provider P (enabled) + allowlist `a@x.io` + user bound `(P, sub1, a@x.io)` without password → `findSessionActor` returns the actor; delete the allowlist row → returns null; re-add, disable P → null; a user with a password and a stale binding → still returns the actor.
  - `setupDoneSql` true for a bound user whose provider is disabled.
  - `lastAdminGuardStmt` succeeds when a password admin exists; batch `[disable that admin, guard]` throws, `isLastAdminGuardViolation(err)` is true, and the admin is still enabled afterwards.
  - `isLastAdminGuardViolation` false for a UNIQUE violation and for a non-Error.
  - `revokeUsersAccessStmts` deletes only the matched user's sessions and revokes only their unrevoked tokens (an already-revoked token keeps its original `revoked_at`).
- [ ] **Step 2: Run** `pnpm --filter gateway exec vitest run tests/core/db/credential.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the interfaces above.** `updateUserStmt` in `core/db/users.ts` keeps its conditional `WHERE` but drops the `losesSsoProof`/`ssoEmail` parts (SSO no longer changes through PATCH /users); its last-admin subquery uses the new `provenAdminSql`.
- [ ] **Step 4: Run the same test file.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(auth): evaluate SSO access live and guard the last admin`.

---

### Task 3: Shared schemas and types

**Files:**
- Modify: `packages/shared/src/admin.ts`
- Test: `packages/shared/tests/admin.test.ts`

**Interfaces:**
- Produces (all exported from `@hookflare/shared`):
  - `isAllowedOidcUrl(url: string): boolean` — moved verbatim from `apps/gateway/src/admin/auth/oidc-config.ts`.
  - `SSO_ALLOWLIST_MAX = 1000`.
  - `normalizeAllowlist(lines: readonly string[]): { emails: string[]; invalid: string[] }` — trim+lowercase each line, skip empty, dedupe preserving first-seen order; a line is invalid unless it contains `@`, length ≤ 254, and matches `USERNAME_PATTERN`. `invalid` holds the trimmed original lines.
  - `createSsoProviderRequest` = `z.strictObject({ name: z.string().trim().min(1).max(64), issuer: z.string().trim().max(2048).refine(isAllowedOidcUrl), client_id: z.string().trim().min(1).max(255), client_secret: z.string().min(1).max(1024), enabled: z.boolean().default(true), ...optionalReason })`.
  - `patchSsoProviderRequest` = strict object of the same fields all optional (no default on `enabled`), refined: at least one of `name`, `issuer`, `client_id`, `client_secret`, `enabled` present.
  - `putSsoAllowlistRequest` = `z.strictObject({ emails: z.array(z.string().max(320)).max(SSO_ALLOWLIST_MAX), ...optionalReason })`.
  - `type SsoProvider = { id: string; name: string; issuer: string; client_id: string; client_secret_fingerprint: string; enabled: boolean; allowed_email_count: number; bound_user_count: number; created_at: number; updated_at: number }`.
  - `type SsoAllowlist = { emails: string[] }`.
  - `AuthState`: remove `sso`; add `sso_providers: { id: string; name: string }[]`.
  - `User`: remove `sso_email`, `sso_linked`; add `sso: { provider_id: string; provider_name: string; email: string } | null`.
  - `Me`: replace `sso_email` with `sso_provider_name: string | null`.
  - `createUserRequest`: back to `password` required, no `sso_email`, no refine. `patchUserRequest`: remove `sso_email`; refine message `"role or disabled is required"`. Delete the exported `ssoEmail` schema.
- [ ] **Step 1: Write failing tests:** `normalizeAllowlist(["  A@X.io", "", "a@x.io", "b@x.io", "not-an-email", "x".repeat(250) + "@x.io"])` → `{ emails: ["a@x.io", "b@x.io"], invalid: ["not-an-email", <the long line>] }`; `createSsoProviderRequest` rejects issuer `http://example.com` and accepts `http://127.0.0.1:9400`; `patchSsoProviderRequest.safeParse({}).success === false`; `putSsoAllowlistRequest` rejects 1,001 lines; `createUserRequest` rejects a body without `password`.
- [ ] **Step 2: Run** `pnpm --filter @hookflare/shared exec vitest run`. Expected: FAIL.
- [ ] **Step 3: Implement.** Delete `isAllowedOidcUrl` from the gateway's `oidc-config.ts` and import it from `@hookflare/shared` in `oidc.ts`.
- [ ] **Step 4: Run the shared tests.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(shared): add SSO provider and allowlist schemas`.

---

### Task 4: Provider storage and OIDC client per provider

**Files:**
- Create: `apps/gateway/src/core/sso-providers.ts`, `apps/gateway/src/core/db/sso-providers.ts`
- Modify: `apps/gateway/src/admin/auth/oidc-config.ts`, `apps/gateway/src/admin/auth/oidc.ts`, `apps/gateway/src/admin/auth/sso-cookie.ts`
- Test: `apps/gateway/tests/core/sso-providers.test.ts`, `apps/gateway/tests/core/db/sso-providers.test.ts`, `apps/gateway/tests/admin/auth/oidc.test.ts`, `apps/gateway/tests/admin/auth/sso-cookie.test.ts`; in `apps/gateway/tests/admin/auth/oidc-config.test.ts` keep only `normalizeEmail` cases

**Interfaces:**
- Consumes: `encryptSecret`, `decryptSecret`, `secretFingerprint` from `core/crypto.ts`; `ssoProviders`, `ssoAllowedEmails` from Task 1.
- Produces:
  - `oidc-config.ts`: only `normalizeEmail(raw: string): string` and `type OidcClientConfig = { providerId: string; issuer: string; clientId: string; clientSecret: string }`. `oidcConfig`, `oidcAdminEmails`, `OidcConfig`, `OidcOnConfig` deleted.
  - `oidc.ts`: `loadProvider`, `authorizationUrl`, `exchangeAndVerify` take `OidcClientConfig` instead of `OidcOnConfig`. Cache key `${providerId}\n${issuer}` everywhere the cache is read or written.
  - `sso-cookie.ts`: `SsoFlow` gains `providerId: string`; `isSsoFlow` requires it to be a string.
  - `core/sso-providers.ts`:
    - `sealClientSecret(env: AppEnv, providerId: string, secret: string): Promise<{ clientSecretEnc: string; clientSecretFingerprint: string }>` (AAD `sso_provider:${providerId}`).
    - `loadEnabledProvider(db: Db, env: AppEnv, providerId: string): Promise<OidcClientConfig | null>` — null if missing or disabled.
  - `core/db/sso-providers.ts`:
    - `listSsoProviders(db: Db): Promise<Array<SsoProviderRow & { allowedEmailCount: number; boundUserCount: number }>>` ordered by `createdAt`.
    - `getSsoProvider(db: Db, id: string): Promise<SsoProviderRow | undefined>`.
    - `listEnabledProviderOptions(db: Db): Promise<{ id: string; name: string }[]>` ordered by `name`.
    - `listAllowedEmails(db: Db, providerId: string): Promise<string[]>` ordered by `email`.
    - `isEmailAllowed(db: Db, providerId: string, email: string): Promise<boolean>`.
- [ ] **Step 1: Write failing tests:** seal → `loadEnabledProvider` round-trips the secret; disabled provider → null; unknown id → null; a secret sealed for provider A fails to open as provider B (rejects with `DecryptError`). `oidc.test.ts`: two configs with the **same issuer** and different `providerId` each trigger their own discovery fetch. `sso-cookie.test.ts`: a sealed flow without `providerId` reads as null. Counts in `listSsoProviders` reflect seeded allowlist rows and bound users.
- [ ] **Step 2: Run** `pnpm --filter gateway exec vitest run tests/core/sso-providers.test.ts tests/core/db/sso-providers.test.ts tests/admin/auth`. Expected: FAIL.
- [ ] **Step 3: Implement.** Update existing `oidc.test.ts` fixtures from `OidcOnConfig` to `OidcClientConfig` (add `providerId`).
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(auth): load OIDC client config per provider`.

---

### Task 5: Sign-in resolution and SSO routes

**Files:**
- Rewrite: `apps/gateway/src/core/db/sso.ts`, `apps/gateway/src/admin/routes/sso.ts`
- Test: `apps/gateway/tests/core/db/sso.test.ts`, `apps/gateway/tests/admin/routes/sso.test.ts` (rewrite; reuse `tests/helpers/fake-idp.ts`)

**Interfaces:**
- Consumes: Task 2 `canSignInSql`; Task 4 `loadEnabledProvider`, `isEmailAllowed`, `OidcClientConfig`, `SsoFlow.providerId`.
- Produces in `core/db/sso.ts`:
  - `type SsoResolution = { kind: "bound"; user: UserRow } | { kind: "linkable"; user: UserRow } | { kind: "conflict" } | { kind: "none" }`.
  - `resolveSsoUser(db: Db, a: { providerId: string; subject: string; email: string }): Promise<SsoResolution>` — `bound` if a user has `(providerId, subject)`; else look up `username = email`: no binding → `linkable`, bound to anything else → `conflict`; no such user → `none`.
  - `bindSsoStmt(db, a: { username: string; providerId: string; subject: string; email: string; now: number })` — update where `username` matches and `sso_subject IS NULL`, `.returning()`.
  - `refreshSsoEmailStmt(db, a: { username: string; email: string; now: number })` — set `sso_email` for a bound user.
  - `insertSsoSessionStmt(db, a: { idHash: string; username: string; providerId: string; subject: string; now: number })` — inserts only when the user is enabled, bound to `(providerId, subject)`, and `${canSignInSql}` holds.
  - `provisionViewerStatements(db, a: { email: string; providerId: string; subject: string; now: number; idHash: string })` — replaces `jitAdminStatements`: insert user (`username = email`, role `viewer`, no password, bound) `onConflictDoNothing` on username, `auditInsertIfChanged` `user.onboarded` with diff `{ role: "viewer", via: "sso", provider_id }`, session insert gated on `changes() > 0`.
- Routes (`ssoRoutes()` mounted at `/auth/sso` as today):
  - `GET /:providerId/start` — `loadEnabledProvider` null → `404 { error: "not_found" }`; otherwise as today, plus `providerId` in the flow cookie.
  - `GET /callback` — after the flow check, `loadEnabledProvider(flow.providerId)` null → `sso_failed` (log `reason: "provider_gone"`). After token verification, resolution order is exactly spec §Sign-in flow steps 1–5. A bound user whose `sso_email` differs from the verified email gets `refreshSsoEmailStmt` in the same batch as, and before, the session insert.
  - Error mapping: only real protocol rejections (OIDC error responses, ID token/claim validation failures, state/nonce/PKCE mismatch) map to `sso_failed`; network errors, non-JSON or HTML bodies, TLS/DNS failures, and unknown throws during discovery, JWKS, or token exchange map to `sso_unavailable`. Keep the branch's existing tests for this split.
- [ ] **Step 1: Write failing route tests** (one `it` each): allowlisted new email → 302 to `next`, user exists with role `viewer`, `user.onboarded` audit with `via: "sso"`; email not allowlisted → `sso_not_allowed`; bound user signs in; bound user disabled → `sso_disabled_user`; existing password user with `username = email` and no binding → linked and signed in, password kept; email already bound via provider A, signing in via provider B → `sso_identity_conflict`; after clearing that binding, provider B links (Review Focus 3); provider disabled between start and callback → `sso_failed` (Review Focus 4); bound user's provider email changed to another allowlisted email → signs in and `sso_email` updated; `/start` for disabled or unknown provider → 404; two concurrent first sign-ins create one user and one `user.onboarded` row. Also: discovery fetch throws `TypeError("fetch failed")` → `sso_unavailable`; token endpoint returns `{"error":"invalid_grant"}` with 400 → `sso_failed`; the auto-created viewer's `user.onboarded` audit row has `provider_id` equal to P's id.
- [ ] **Step 2: Run** `pnpm --filter gateway exec vitest run tests/core/db/sso.test.ts tests/admin/routes/sso.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(auth): sign in through any enabled SSO provider`.

---

### Task 6: Auth state, setup, and `/me`

**Files:**
- Modify: `apps/gateway/src/admin/routes/auth.ts`, `apps/gateway/src/admin/routes/me.ts`
- Test: `apps/gateway/tests/admin/routes/auth.test.ts`, `apps/gateway/tests/admin/routes/me.test.ts`

**Interfaces:**
- Consumes: `setupDoneSql` (Task 2), `listEnabledProviderOptions` (Task 4).
- Produces: `GET /auth/state` → `{ setup_required, turnstile_site_key, sso_providers }`. `POST /auth/setup` no longer returns `setup_via_sso` and reads no OIDC env. `GET /me` adds `sso_provider_name` (name of the provider the user is bound to; null when unbound).
- [ ] **Step 1: Write failing tests:** state lists only enabled providers sorted by name; `sso_providers: []` when none; `setup_required` stays false when the only user is SSO-bound to a disabled provider; setup succeeds on a fresh DB; `/me` returns `sso_provider_name: "Acme"` for a bound user and `null` for a password-only user.
- [ ] **Step 2: Run** `pnpm --filter gateway exec vitest run tests/admin/routes/auth.test.ts tests/admin/routes/me.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement;** delete the `misconfigured` logging and the `setup_via_sso` branch.
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(auth): list SSO providers in auth state; setup is password only`.

---

### Task 7: Admin routes for providers and allowlists

**Files:**
- Create: `apps/gateway/src/admin/routes/sso-providers.ts`
- Modify: `apps/gateway/src/admin/router.ts` (mount `routes.route("/sso-providers", ssoProviderRoutes())`), `apps/gateway/src/core/audit.ts`
- Test: `apps/gateway/tests/admin/routes/sso-providers.test.ts`

**Interfaces:**
- Consumes: Task 2 `revokeUsersAccessStmts`, `lastAdminGuardStmt`, `isLastAdminGuardViolation`; Task 3 schemas and `normalizeAllowlist`; Task 4 `sealClientSecret` and queries; `readJson`, `auditStmt` from `admin/http.ts`; `requirePermission` from `admin/auth/permission.ts`; `newId("ssp", at)`.
- Produces:
  - `AuditAction` adds `"sso_provider.created" | "sso_provider.updated" | "sso_provider.deleted" | "sso_provider.emails_changed" | "user.sso_unlinked"`; removes `"user.sso_changed"`.
  - `toSsoProvider(row: SsoProviderRow & { allowedEmailCount: number; boundUserCount: number }): SsoProvider`.
  - `ssoProviderRoutes()`, every route behind `requirePermission("users.manage")`:
    - `GET /` → `{ data: SsoProvider[] }`.
    - `POST /` → `201 SsoProvider`. Unique violation → `409 { error: "sso_provider_exists" }`. Audit `sso_provider.created` diff `{ name, issuer, client_id, enabled, fingerprint }`.
    - `PATCH /:id` → `200 SsoProvider`; unknown → 404; `issuer` present and different → `400 { error: "invalid_request" }`; omitted `client_secret` keeps the sealed value; unique violation → 409 `sso_provider_exists`. `enabled` true → false prepends `revokeUsersAccessStmts({ usersWhere: sso_provider_id = id })` and appends `lastAdminGuardStmt`. Audit diff holds only changed fields as `{ from, to }`; a secret change appears as `fingerprint: { from, to }`. No change → 200 without a batch. "Changed" means different from the stored value, never merely present in the body: `PATCH { enabled: true }` on an enabled provider, or `PATCH { name: <current name> }`, revokes nothing, writes no audit row, and runs no batch; only a true → false transition of `enabled` revokes.
    - `DELETE /:id` → `204`; unknown → 404. Batch order: revoke bound users, clear `sso_provider_id/sso_subject/sso_email` on bound users, delete allowlist rows, delete provider, audit `sso_provider.deleted` diff `{ name, issuer, unbound_users }`, guard.
    - `GET /:id/emails` → `SsoAllowlist`; unknown → 404.
    - `PUT /:id/emails` → `normalizeAllowlist(body.emails)`; any invalid → `400 { error: "invalid_request", invalid }`, nothing written. Compute `added`/`removed` against the current list; both empty → `200` current list, no batch. Batch order: revoke users bound to this provider whose `sso_email` is in `removed` (`sso_email IN (SELECT value FROM json_each(?))`), delete removed rows, insert added rows (`INSERT … SELECT ?, value, ? FROM json_each(?)`), audit `sso_provider.emails_changed` diff `{ added, removed }`, guard. Returns the new `SsoAllowlist`.
  - Every batch ending with `lastAdminGuardStmt` maps `isLastAdminGuardViolation(err)` to `409 { error: "last_admin" }` and rethrows anything else.
- [ ] **Step 1: Write failing tests:** viewer and operator get 403 on every route; create returns the fingerprint and never the secret, and the audit row's `diff_json` does not contain the secret string; duplicate name and duplicate issuer → 409; PATCH name only keeps the secret (`loadEnabledProvider` still returns the old secret); PATCH issuer → 400; disabling revokes bound users' sessions and tokens; sole admin SSO-only on P → disabling P is `409 last_admin` and P stays enabled (Review Focus 2); delete with a sole SSO-only admin → 409; delete with a password admin → 204, bound users unbound, allowlist gone; emails PUT revokes removed users' sessions and tokens, and re-adding the email does not restore them (Review Focus 1); emails PUT with one invalid line → 400 listing it, list unchanged (Review Focus 5); emails PUT identical list → 200 and no audit row; PUT of 1,000 emails succeeds (proves `json_each`, not bound params). PATCH `{ enabled: true, name: <current> }` on an enabled provider → 200, bound users' sessions still valid, no audit row; PUT of 1,001 emails → 400; GET and every mutation on an unknown id → 404; a viewer-role user's session is still valid after an unrelated provider is disabled.
- [ ] **Step 2: Run** `pnpm --filter gateway exec vitest run tests/admin/routes/sso-providers.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(admin): manage SSO providers and allowlists`.

---

### Task 8: Users routes — remove per-user SSO email, add unlink

**Files:**
- Modify: `apps/gateway/src/admin/routes/users.ts`
- Test: `apps/gateway/tests/admin/users.test.ts`

**Interfaces:**
- Consumes: Task 2 statements, Task 3 `User` type.
- Produces:
  - `toUser(row: UserRow, providerNames: ReadonlyMap<string, string>): User` — `sso` is `{ provider_id, provider_name, email }` when `ssoSubject` is set and the provider name is known, else `null`. `GET /users` loads provider names once.
  - `POST /users` back to password-required (revert the branch's `sso_email` handling and `sso_email_taken`).
  - `PATCH /users/:username` loses all `sso_email` handling, including the branch's session/token revocation block for SSO changes.
  - `POST /users/:username/sso/unlink` → unknown → 404; unbound → `200` unchanged, no audit; bound → batch `[...revokeUsersAccessStmts({ usersWhere: username = ? }), clear binding, audit user.sso_unlinked diff { provider_id, email }, lastAdminGuardStmt]` → `200 User`; guard violation → `409 last_admin`.
- [ ] **Step 1: Write failing tests:** list shows `sso` for a bound user and `null` otherwise; create without password → 400; PATCH with `sso_email` → 400; unlink clears the binding, revokes sessions and tokens, writes the audit row; unlinking the only proven admin (SSO-only) → 409 and binding intact; unlinking an unbound user → 200 and no audit row. Delete the branch's `sso_email` tests in this file.
- [ ] **Step 2: Run** `pnpm --filter gateway exec vitest run tests/admin/users.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(users): show SSO binding and unlink it`.

---

### Task 9: Remove OIDC env configuration; gateway green

**Files:**
- Modify: `apps/gateway/src/env.ts` (drop `OIDC_CLIENT_SECRET`), `apps/gateway/wrangler.jsonc`, `apps/gateway/wrangler.staging.jsonc` (drop the four `OIDC_*` vars), regenerate `apps/gateway/worker-configuration.d.ts`
- Modify any remaining test that sets `OIDC_*`

- [ ] **Step 1: Remove the vars and the secret type; run** `pnpm cf-typegen` (no `.dev.vars` present).
- [ ] **Step 2: Run** `grep -rn "OIDC_\|oidcConfig\|oidcAdminEmails\|setup_via_sso\|jitAdmin\|sso_email_taken\|user.sso_changed" apps packages tools`. Expected: no matches.
- [ ] **Step 3: Run** `pnpm --filter gateway exec tsc --noEmit && pnpm --filter gateway exec vitest run --coverage`. Expected: PASS, 100% on all four metrics.
- [ ] **Step 4: Commit** `refactor(auth): drop OIDC environment configuration`.

---

### Task 10: Dashboard — login, setup, and account menu

**Files:**
- Modify: `apps/dashboard/src/components/SsoButton.tsx`, `apps/dashboard/src/pages/LoginPage.tsx`, `apps/dashboard/src/pages/SetupPage.tsx`, `apps/dashboard/src/components/AppShell.tsx`
- Test: `apps/dashboard/tests/components/SsoButton.test.tsx`, `apps/dashboard/tests/pages/LoginPage.test.tsx`, `apps/dashboard/tests/pages/SetupPage.test.tsx`, `apps/dashboard/tests/components/AppShell.test.tsx`

**Interfaces:**
- Consumes: `AuthState.sso_providers`, `Me.sso_provider_name`.
- Produces: `SsoButton({ providerId, name, next }: { providerId: string; name: string; next: string })` → `href = /api/admin/v1/auth/sso/${encodeURIComponent(providerId)}/start?next=${encodeURIComponent(safeNext(next))}`, label `Sign in with ${name}`.
- [ ] **Step 1: Write failing tests:** login renders one link per provider in the order given, none when `sso_providers` is `[]` or missing; `sso_error=sso_not_allowed` shows "This email is not allowed to sign in with single sign-on." (replaces the `sso_not_provisioned` copy); the setup page shows only the password form even when providers exist; the account menu shows "Signs in with ‹provider name›" when `has_password` is false and `sso_provider_name` is set.
- [ ] **Step 2: Run** `pnpm --filter dashboard exec vitest run tests/components/SsoButton.test.tsx tests/pages/LoginPage.test.tsx tests/pages/SetupPage.test.tsx tests/components/AppShell.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement;** remove the `setup_via_sso` branch from `SetupPage`.
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(dashboard): one sign-in button per SSO provider`.

---

### Task 11: Dashboard — Settings → SSO tab

**Files:**
- Create: `apps/dashboard/src/lib/queries/sso-providers.ts`, `apps/dashboard/src/pages/settings/SsoTab.tsx`, `apps/dashboard/src/pages/settings/SsoProviderDialog.tsx`, `apps/dashboard/src/pages/settings/SsoAllowlistDialog.tsx`
- Modify: `apps/dashboard/src/lib/queries/keys.ts` (add `ssoProviders: { all: ["sso-providers"] as const, emails: (id: string) => ["sso-providers", id, "emails"] as const }`), `apps/dashboard/src/pages/SettingsPage.tsx` (tab value `"sso"`, label "SSO", shown with `users.manage`, after Users; extend the `settingsSearch` enum and `allowed` map)
- Test: `apps/dashboard/tests/pages/settings/SsoTab.test.tsx`, `apps/dashboard/tests/pages/SettingsPage.test.tsx`

**Interfaces:**
- Consumes: Task 7 routes; `api` from `lib/api.ts`; `normalizeAllowlist`, `SsoProvider`, `SsoAllowlist` from shared.
- Produces: hooks `useSsoProviders()`, `useSsoAllowlist(id: string)`, `useCreateSsoProvider()`, `usePatchSsoProvider(id: string)`, `useDeleteSsoProvider(id: string)`, `usePutSsoAllowlist(id: string)`; every mutation invalidates `qk.ssoProviders.all` and `qk.authState`.
- UI (follow `AlertsTab.tsx` layout and dialog patterns):
  - Table: name, issuer, enabled switch, allowed email count, bound user count, actions Edit / Emails / Delete. Empty state: "No SSO providers yet."
  - Callback URL block above the table: `${window.location.origin}/api/admin/v1/auth/sso/callback` with a copy button.
  - Provider dialog: Name, Issuer (read-only when editing), Client ID, Client secret (`type="password"`; on edit, placeholder "Leave empty to keep the current secret" and omitted from PATCH when empty), Enabled.
  - Allowlist dialog: textarea, one email per line; live count from `normalizeAllowlist`; invalid lines listed under the field and Save disabled while any exist; a server `invalid` list is shown the same way.
  - Delete confirmation: "Delete ‹name›? ‹n› bound users lose SSO access and are signed out."
  - Error copy: `sso_provider_exists` → "A provider with this name or issuer already exists."; `last_admin` → "This would leave no admin able to sign in."
  - Backend errors show inside the open dialog only, separate from field validation errors. Submit buttons are disabled while a mutation is pending; a dialog reopened after cancel starts from the current server values with validation state cleared. Never render raw field names or error codes as copy.
- [ ] **Step 1: Write failing tests:** tab hidden without `users.manage`; list renders counts; editing with an empty secret omits `client_secret`; toggling enabled sends `PATCH { enabled: false }` and shows the `last_admin` copy on 409; allowlist dialog disables Save with an invalid line and sends normalized emails; delete confirmation shows the bound count; copy button writes the callback URL. Also: a 409 `sso_provider_exists` shows its copy inside the provider dialog; double-clicking Save sends one request; reopening the allowlist dialog after cancelling an invalid edit shows the saved list and no invalid-lines message.
- [ ] **Step 2: Run** `pnpm --filter dashboard exec vitest run tests/pages/settings/SsoTab.test.tsx tests/pages/SettingsPage.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(dashboard): manage SSO providers in Settings`.

---

### Task 12: Dashboard — Users tab

**Files:**
- Modify: `apps/dashboard/src/pages/settings/UsersTab.tsx`
- Test: `apps/dashboard/tests/pages/settings/UsersTab.test.tsx`

- [ ] **Step 1: Write failing tests:** the add-user form has no SSO email field and requires a password; a bound user row shows "SSO · ‹provider name› · ‹email›"; Unlink SSO asks for confirmation, calls `POST /users/:username/sso/unlink`, and shows "This would leave no admin able to sign in." on `409 last_admin`; unbound rows have no Unlink action. Remove the branch's `SsoAccessDialog` tests.
- [ ] **Step 2: Run** `pnpm --filter dashboard exec vitest run tests/pages/settings/UsersTab.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement;** delete `SsoAccessDialog` and `ssoErrorText`.
- [ ] **Step 4: Run** `pnpm --filter dashboard exec vitest run --coverage && pnpm typecheck && pnpm lint`. Expected: PASS, dashboard at 100%.
- [ ] **Step 5: Commit** `feat(dashboard): show and unlink SSO bindings in Users`.

---

### Task 13: End-to-end test with the fake provider

**Files:**
- Modify: `apps/dashboard/playwright.config.ts` (remove the `--var OIDC_*` flags; keep starting `tools/fake-oidc`), `apps/dashboard/tests/e2e/sso.spec.ts`

- [ ] **Step 1: Rewrite `sso.spec.ts`** as a serial suite: set up the instance with a password admin through `/setup`; in Settings → SSO add provider "Fake IdP" with issuer `http://127.0.0.1:${FAKE_OIDC_PORT}`, client ID `hookflare-e2e`, secret `e2e-secret`; open Emails and save `viewer@example.com`; sign out; on `/login` click "Sign in with Fake IdP", enter `viewer@example.com`, and see the account menu for `viewer@example.com`; sign in with `stranger@example.com` and see the not-allowed message; as admin remove `viewer@example.com` from the list, then reload in the viewer's browser context and land on `/login`.
- [ ] **Step 2: Run** `pnpm --filter dashboard e2e -- tests/e2e/sso.spec.ts`. Expected: PASS.
- Process rule: never stop, kill, or restart a process you did not start (no `pkill -f`); if a port is busy, pick another free port via the config's env var. Never run two Playwright suites at once, and stop every server you started before you finish.
- [ ] **Step 3: Run the full suite** `pnpm --filter dashboard e2e`. Expected: PASS.
- [ ] **Step 4: Commit** `test(e2e): cover SSO providers managed in Settings`.

---

### Task 14: Documentation

**Files:**
- Modify: `docs/sso.md` (rewrite to the new behavior, keep the section layout), `docs/users.md`, `docs/login.md`, `docs/settings.md` (add the SSO tab), `docs/audit.md` (new actions; `user.sso_changed` removed), `docs/runbook.md` (remove OIDC var/secret setup and admin-email recovery; recovery is the existing password-hash SQL file procedure; add "register `https://<host>/api/admin/v1/auth/sso/callback` at the provider"), `docs/architecture.md` and `README.md` wherever they mention OIDC vars
- Modify (sibling repo; follow `../com/AGENTS.md`, use bun): `../com/app/routes/opensource-hookflare.tsx` (VI and EN copy: SSO through multiple OIDC providers managed in Settings), `../com/tests/hookflare-page.test.ts`, `../com/docs/open-source.md`

- [ ] **Step 1: Update the Hookflare docs.** Every source/test link in `docs/sso.md` must point at a file that exists (add `routes/sso-providers.ts`, `core/sso-providers.ts`, `SsoTab.tsx`, and their tests).
- [ ] **Step 2: Run** `grep -rn "OIDC_ISSUER\|OIDC_ADMIN_EMAILS\|setup_via_sso\|sso_email_taken" docs README.md`. Expected: no matches.
- [ ] **Step 3: Update the HĐG page and its test; run** `cd ../com && bun test tests/hookflare-page.test.ts`. Expected: PASS.
  Before editing `../com`, run `git -C ../com status --porcelain` and `git -C ../com branch --show-current`. If it is dirty or on an unrelated in-progress branch, do not commit there: stop with a `QUESTION:`. Route every new VI and EN string through the page's existing copy structure; the test asserts both languages mention multiple OIDC providers managed in Settings.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm lint && pnpm test:coverage`. Expected: all PASS, 100% coverage.
- [ ] **Step 5: Commit** in each repo: `docs: document SSO providers managed in Settings`.
