# Users and permissions

[Documentation index](README.md)

## Business rules and current behavior

Roles apply globally within a deployment. Each role includes the permissions of the previous role.

| Role | Permissions |
| --- | --- |
| Viewer | `events.read`: inspect metadata, statistics, and delivery history |
| Operator | Viewer plus `payload.read`, `deliveries.replay`, `destinations.operate` |
| Admin | Operator plus `config.write`, `users.manage`, `audit.read`, `settings.manage` |

Admins (`users.manage`) create accounts with a password; change roles; disable and re-enable users; reset passwords; manage SSO providers and allowlists; and unlink SSO bindings. Usernames are identifiers, not editable display names; there is no rename or delete. New usernames follow the [username rule](login.md#business-rules-and-current-behavior); the `:username` path parameter is only trimmed and lowercased, so any existing row can be managed.

The last proven admin cannot be demoted, disabled, or cut off from sign-in (`409 last_admin`). A proven admin is an enabled admin who can still sign in: a password while password login is allowed (it does not count while [Require SSO sign-in](sso.md#business-rules-and-current-behavior) is on), or a live SSO binding (bound to an enabled provider whose allowlist still contains the binding email). The check runs inside the conditional update, so two concurrent demotions cannot both pass. A password-less, SSO-less admin row does not count, because it cannot sign in. An admin cannot disable their own account (`409 self_disable`). Role and disabled state are read on every request, so a change applies to the user's next request.

A user row with neither a password hash nor an SSO binding (`has_password: false`, `sso: null`) cannot sign in with a session or token. An admin password reset gives such a row a password. SSO-only users sign in through [single sign-on](sso.md) and own API tokens like any other user. See [login](login.md) for how setup claims a password-less row.

Disabling a user revokes all of their live [API tokens](api-tokens.md) in the same batch as the update and then deletes their sessions; re-enabling restores neither. An admin password reset treats the account as compromised: the new hash, deletion of all the user's sessions, and revocation of all their API tokens run in one batch. A reset does not re-enable a disabled user and leaves SSO access and any SSO binding intact. While [Require SSO sign-in](sso.md#business-rules-and-current-behavior) is on, Add user and Reset password still work and store the password, but it cannot be used to sign in or to get an API token until the mode is turned off; such a user needs a live SSO binding.

Unlinking a user's SSO binding, disabling or deleting its provider, or removing its allowlist email deletes that user's sessions and revokes their API tokens in the same batch, and is audited. A change that would leave no proven admin is refused (`409 last_admin`). A request that changes nothing writes no audit row and leaves sessions untouched.

## Design and interaction

API routes under `/api/admin/v1/users`, all requiring `users.manage`:

- `GET /` lists users ordered by username, with a username cursor (`limit` 1–100, default 50). Each item has `username`, `role`, `created_at`, `updated_at`, `disabled_at`, `has_password`, and `sso` (`{ provider_id, provider_name, email }` when bound, else `null`). Provider names are loaded once per request.
- `POST /` takes `username`, `role`, `password`, and optional `reason`. It returns `201` or `409 user_exists`. Audited as `user.created`.
- `PATCH /:username` takes `role` and/or `disabled`, plus optional `reason`. A request that changes nothing returns the current user and writes nothing. Otherwise it records `user.disabled`, `user.enabled`, or `user.role_changed`, with the change in the diff. An unknown user is `404 not_found`. Disabling a sole proven admin is `409 last_admin`.
- `POST /:username/sso/unlink` clears `sso_provider_id`, `sso_subject`, and `sso_email`, revokes sessions and API tokens, and audits `user.sso_unlinked`; unknown users are `404`, unbound users return the current user with no audit, and unlinking the last proven admin is `409 last_admin`.
- `POST /:username/password` takes `password` and optional `reason`; returns `204` and records `user.password_reset` with no password data in the diff.
- `/:username/tokens` is [API token management](api-tokens.md).

Settings → Users is visible with `users.manage`. The add-user row takes username (trimmed and lowercased before sending), password, and role; the submit stays disabled until a username and password are present. The table shows each user's role selector, status badge with the disable time, an SSO badge `SSO · <provider name> · <email>` when bound, and row actions: Reset password, Unlink SSO (only when bound), API tokens, and Enable or Disable. The signed-in user's row has a locked role selector and offers only API tokens, so the first admin can issue a token for automation. Role changes and enable/disable go through a confirmation with an optional reason. Unlink has its own confirmation without a reason field (the route takes no body): it warns that the user loses SSO access and is signed out, disables its confirm button while the request runs, and reports "This would leave no admin able to sign in." on `409 last_admin`; closing the dialog clears the error. The reset dialog asks before closing while a typed password is unsaved, clears it on every close, and on success tells the admin that the user was signed out everywhere and the new password must be handed over out of band. Its wording does not change while Require SSO sign-in is on, even though the new password is unusable until the mode is turned off.

Hide unavailable UI actions, but enforce permissions on the server: `requirePermission()` answers `403 forbidden` with the `required` permission, and a router test asserts that every admin route except `/me` and the public auth routes declares one. A stale role or direct URL must still receive a meaningful 403. Never treat hidden navigation as the security boundary.

## Ideas, boundaries, and open work

Per-project roles and custom roles are backlog ideas. Cloudflare Access JWTs are not a login mode; OIDC email identities sign in through [single sign-on](sso.md). There is no self-registration, and every account is keyed by its username.

## Source and verification entry points

The files below define this behavior and its tests.

- [apps/gateway/src/core/rbac.ts](../apps/gateway/src/core/rbac.ts)
- [apps/gateway/src/admin/auth/permission.ts](../apps/gateway/src/admin/auth/permission.ts)
- [apps/gateway/src/admin/routes/users.ts](../apps/gateway/src/admin/routes/users.ts)
- [apps/gateway/src/core/db/users.ts](../apps/gateway/src/core/db/users.ts)
- [packages/shared/src/admin.ts](../packages/shared/src/admin.ts)
- [apps/dashboard/src/pages/settings/UsersTab.tsx](../apps/dashboard/src/pages/settings/UsersTab.tsx)
- [apps/gateway/tests/admin/rbac-matrix.test.ts](../apps/gateway/tests/admin/rbac-matrix.test.ts)
- [apps/gateway/tests/admin/permission.test.ts](../apps/gateway/tests/admin/permission.test.ts)
- [apps/gateway/tests/admin/router.test.ts](../apps/gateway/tests/admin/router.test.ts)
- [apps/gateway/tests/admin/users.test.ts](../apps/gateway/tests/admin/users.test.ts)
- [apps/gateway/tests/core/rbac.test.ts](../apps/gateway/tests/core/rbac.test.ts)
- [apps/dashboard/tests/pages/settings/UsersTab.test.tsx](../apps/dashboard/tests/pages/settings/UsersTab.test.tsx)
