# Changelog

This is the release index. Hookflare follows [Semantic Versioning](https://semver.org/).
For deployment and compatibility, see the [operations runbook](docs/runbook.md).

## [Unreleased]

See the [feature documentation](docs/README.md) for the current checkout.

## [1.2.1] - 2026-12-11

Cuts D1 writes on an idle deployment: reconcile and alerts record their
heartbeats in one write, the `new_dead` alert cursor is written only when it
advances, and the rollup skips hours with no activity. The scheduled minute
tick now runs reconcile and alerts before the purges. The root deploy config
mirrors the queue consumer's `max_batch_timeout`. Includes migration
`0003_thin_elektra`, which replaces the `backups` status index with a
`(status, finished_at)` index.
See the [architecture](https://github.com/huongda-group/hookflare/blob/1.2.1/docs/architecture.md),
[alerts](https://github.com/huongda-group/hookflare/blob/1.2.1/docs/alerts.md),
and [overview](https://github.com/huongda-group/hookflare/blob/1.2.1/docs/overview.md)
documentation.

## [1.2.0] - 2026-12-11

Adds the ingress request log: every request to an existing, active source is
recorded with its outcome (accepted, duplicate, unauthorized, payload too
large, invalid, rate limited, unavailable), HTTP status, reason, and redacted
headers, and is browsable on the new Monitor → Requests page and from event
detail. Retention is configurable in Settings → Storage (default 14 days).
Also adds a one-click **Deploy to Cloudflare** button backed by Workers Builds.
Includes the expand-only migration `0002_long_mephisto`.
See the [request log documentation](https://github.com/huongda-group/hookflare/blob/1.2.0/docs/requests.md)
and the [operations runbook](https://github.com/huongda-group/hookflare/blob/1.2.0/docs/runbook.md)
for the deploy button and new log signals.

## [1.1.0] - 2026-12-09

Adds OpenID Connect single sign-on for dashboard users, managed in
Settings → SSO: any number of OIDC providers with per-provider email
allowlists, SSO bindings on the Users tab, and an SSO-only switch that turns
off password login. Includes the expand-only migration `0001_foamy_ezekiel`.
See the [SSO documentation](https://github.com/huongda-group/hookflare/blob/1.1.0/docs/sso.md)
and the [operations runbook](https://github.com/huongda-group/hookflare/blob/1.1.0/docs/runbook.md)
for upgrade and break-glass recovery.

## [1.0.0] - 2026-11-23

First release: inbound webhook gateway on Cloudflare Workers with source
authentication, at-least-once signed delivery with retries and replay, the
operator dashboard, built-in login with API tokens and RBAC, alerts, archival,
and D1 backups. See the [feature documentation](https://github.com/huongda-group/hookflare/tree/1.0.0/docs)
at this tag and the [installation guide](https://github.com/huongda-group/hookflare/tree/1.0.0#installation).

[Unreleased]: https://github.com/huongda-group/hookflare/compare/1.2.1...HEAD
[1.2.1]: https://github.com/huongda-group/hookflare/releases/tag/1.2.1
[1.2.0]: https://github.com/huongda-group/hookflare/releases/tag/1.2.0
[1.1.0]: https://github.com/huongda-group/hookflare/releases/tag/1.1.0
[1.0.0]: https://github.com/huongda-group/hookflare/releases/tag/1.0.0
