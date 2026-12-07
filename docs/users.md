# Users and permissions

[Documentation index](README.md)

## Business rules and current behavior

Roles apply globally within a deployment. Each role includes the permissions of the previous role.

| Role | Permissions |
| --- | --- |
| Viewer | `events.read`: inspect metadata, statistics, and delivery history |
| Operator | Viewer plus `payload.read`, `deliveries.replay`, `destinations.operate` |
| Admin | Operator plus `config.write`, `users.manage`, `audit.read`, `settings.manage` |

Admins (`users.manage`) create accounts with a password, an SSO email, or both; change roles; disable and re-enable users; reset passwords; and manage SSO access. Usernames are identifiers, not editable display names; there is no rename or delete. New usernames follow the [username rule](login.md#business-rules-and-current-behavior); the `:username` path parameter is only trimmed and lowercased, so any existing row can be managed.

The last proven admin cannot be demoted, disabled, or cut off from sign-in (`409 last_admin`). A proven admin is an enabled admin with a password or a bound SSO identity — an SSO email that has never been used does not count, because it may be a typo. The check runs inside the conditional update, so two concurrent demotions cannot both pass. A password-less, SSO-less admin row does not count, because it cannot sign in. An admin cannot disable their own account (`409 self_disable`). Role and disabled state are read on every request, so a change applies to the user's next request.

A user row with neither a password hash nor SSO access (`has_password: false`, no `sso_email`) cannot sign in or authenticate with a session or token, and cannot receive new API tokens (`409 user_has_no_password`). An admin password reset gives such a row a password. SSO-only users sign in through [single sign-on](sso.md) and own API tokens like any other user. See [login](login.md) for how setup claims a password-less row.

A role or status change that repeats the current SSO email leaves SSO access and its binding untouched. Disabling a user revokes all of their live [API tokens](api-tokens.md) in the same batch as the update and then deletes their sessions; re-enabling restores neither. An admin password reset treats the account as compromised: the new hash, deletion of all the user's sessions, and revocation of all their API tokens run in one batch. A reset does not re-enable a disabled user and leaves SSO access and any SSO binding intact.

Setting, changing, or removing a user's SSO email unbinds the old identity and, in the same batch as the update, deletes the user's sessions, revokes their API tokens, and audits `user.sso_changed` with the old and new addresses. An SSO email already used by another user is refused (`409 sso_email_taken`), as is a change that would leave no proven admin (`409 last_admin`). A request that changes nothing writes no audit row and leaves sessions untouched.

## Design and interaction

API routes under `/api/admin/v1/users`, all requiring `users.manage`:

- `GET /` lists users ordered by username, with a username cursor (`limit` 1–100, default 50). Each item has `username`, `role`, `created_at`, `updated_at`, `disabled_at`, `has_password`, `sso_email`, and `sso_linked` (whether the SSO identity has completed its first sign-in).
- `POST /` takes `username`, `role`, an optional `password`, an optional `sso_email` (trimmed, lowercased, valid email, at most 254 characters), and optional `reason`; at least one of password and SSO email is required. It returns `201`, `409 user_exists`, or `409 sso_email_taken`. Audited as `user.created`.
- `PATCH /:username` takes `role` and/or `disabled` and/or `sso_email` (null clears SSO access), plus optional `reason`. A request that changes nothing returns the current user and writes nothing. Otherwise it records one audit entry: `user.sso_changed` when SSO access changes, else `user.disabled` or `user.enabled` when `disabled` is sent, else `user.role_changed`, with the change in the diff. An unknown user is `404 not_found`.
- `POST /:username/password` takes `password` and optional `reason`; returns `204` and records `user.password_reset` with no password data in the diff.
- `/:username/tokens` is [API token management](api-tokens.md).

Settings → Users is visible with `users.manage`. The add-user row takes username (trimmed and lowercased before sending), an optional password, an optional SSO email, and role; the submit stays disabled until a username plus at least one credential is present. The table shows each user's role selector, status badge with the disable time, an SSO badge with the SSO email and `linked` or `pending first sign-in` when the user has SSO access, and row actions: Reset password, Edit SSO access, API tokens, and Enable or Disable. The signed-in user's row has a locked role selector and offers only API tokens, so the first admin can issue a token for automation. Role changes and enable/disable go through a confirmation with an optional reason. The Edit SSO access dialog opens with the current SSO email and warns that saving or removing signs the user out everywhere and revokes their API tokens. Save needs a valid email; removing access is a separate Remove SSO access action, shown only when the user has SSO access. A taken address reports "Another user already uses this SSO email." inside the dialog, and reopening the dialog discards unsaved edits and error state. The reset dialog asks before closing while a typed password is unsaved, clears it on every close, and on success tells the admin that the user was signed out everywhere and the new password must be handed over out of band.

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
