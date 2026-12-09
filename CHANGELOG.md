# Changelog

This is the release index. Hookflare follows [Semantic Versioning](https://semver.org/).
For deployment and compatibility, see the [operations runbook](docs/runbook.md).

## [Unreleased]

See the [feature documentation](docs/README.md) for the current checkout.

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

[Unreleased]: https://github.com/huongda-group/hookflare/compare/1.1.0...HEAD
[1.1.0]: https://github.com/huongda-group/hookflare/releases/tag/1.1.0
[1.0.0]: https://github.com/huongda-group/hookflare/releases/tag/1.0.0
