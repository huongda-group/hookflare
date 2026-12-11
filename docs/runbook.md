# Operations runbook

[Documentation index](README.md). Commands run from the repository root using the pinned tools after `pnpm install`. Read only the section needed for the operation.

**Verification status:** live staging setup, rollback, restore, and monitoring drills remain pending. All remote procedures below are **verify on staging in drill**; this document is not evidence of a deployment or successful recovery. Record results under [Drills](#drills).

## Target environment

| Environment | Config | Deploy | Smoke URL variable |
| --- | --- | --- | --- |
| Staging | `apps/gateway/wrangler.staging.jsonc` | `pnpm deploy:staging` | `HOOKFLARE_STAGING_URL` |
| Production | `apps/gateway/wrangler.jsonc` | `pnpm run deploy` | `HOOKFLARE_URL` |

In commands below, replace `<config>`, `<db-name>`, `<backup-prefix>`, and `<version>` with values for the intended environment. Staging and production must use separate D1, queues, buckets, and secrets. Inspect the config before a remote mutation; do not deploy the all-zero staging database ID.

## Setup

1. Install dependencies and authenticate Wrangler to the intended account. Create resources named in the selected config. For staging:

   ```bash
   pnpm exec wrangler d1 create hookflare-staging --config apps/gateway/wrangler.staging.jsonc --update-config=false
   pnpm exec wrangler queues create hookflare-deliveries-staging
   pnpm exec wrangler queues create hookflare-deliveries-dlq-staging
   pnpm exec wrangler r2 bucket create hookflare-payloads-staging --update-config=false
   pnpm exec wrangler r2 bucket create hookflare-backups-staging --update-config=false
   ```

2. Put the returned D1 ID in the config. Check `DB`, `QUEUE`, `PAYLOADS`, `BACKUPS`, Durable Object/Workflow bindings, cron triggers, and distinct rate-limit namespaces. Set `PUBLIC_BASE_URL` if the ingress origin needs an explicit value. Configure backup bucket protection deliberately; do not assume a bucket lock exists merely because the bucket exists.
3. Generate a 32-byte base64 encryption key (`openssl rand -base64 32`), retain it in the team's password manager, and set secrets interactively:

   ```bash
   pnpm exec wrangler secret put SECRETS_KEY --config <config>
   ```

   Set a Turnstile widget's public `TURNSTILE_SITE_KEY` in config and its `TURNSTILE_SECRET_KEY` through `wrangler secret put`. Both set means enforced; neither means off; one alone fails closed. Local development uses `apps/gateway/.dev.vars.example`, never committed real credentials.

   To offer single sign-on, create the first admin below, then add providers in Settings → SSO (see [single sign-on](sso.md)). Register the redirect URI `https://<worker-host>/api/admin/v1/auth/sso/callback` at each provider; it is the same URI for all providers. Confirm `GET https://<worker-host>/api/admin/v1/auth/state` lists `sso_providers` before opening the URL.
4. Deploy the sink: `pnpm --filter sink run deploy`. First gateway deploy: `node scripts/deploy.mjs --config <config> --skip-smoke`. When the Worker does not exist yet (`wrangler deployments list` fails with API error 10007), the script records `previousVersion: "none"` and lists no Worker rollback. Any other restore-point failure stops the deploy: inspect it; do not claim deployment succeeded or bypass it silently.
5. Open the Worker URL and create the first admin immediately, before the URL is public — setup is first-come and needs no token, and it closes once a password-bearing account exists. Create an admin API token for smoke automation in Settings → Users (on your own row, or on a dedicated automation admin). Store it securely, export it as `HOOKFLARE_API_TOKEN`, set `SINK_URL` and the environment's smoke URL variable, then run smoke.

See [login](login.md), [API tokens](api-tokens.md), and the [root quick start](../README.md) for account and first-webhook details.

**Deploy button.** The root [`wrangler.jsonc`](../wrangler.jsonc) exists only for the README's **Deploy to Cloudflare** button: it has repo-root paths and no `database_id`, so the button provisions fresh resources in the deployer's account. [`scripts/tests/config-parity.test.mjs`](../scripts/tests/config-parity.test.mjs) keeps it in parity with `apps/gateway/wrangler.jsonc`; change both together. On Workers Builds (`WORKERS_CI=1`), `scripts/deploy.mjs` switches to the root config and runs only migrate and deploy, with no restore point, smoke, or record file. It accepts only the production `--config` (so a Workers Builds deploy command such as `pnpm deploy:staging` fails instead of deploying the root config), and a failed run after migrate starts warns that migrations may have been applied. Resource-create commands pass `--update-config=false`, because Wrangler otherwise offers to add the new binding to the root `wrangler.jsonc` it finds from the repo root; root `.dev.vars.example` lists only `SECRETS_KEY`, and `package.json` → `cloudflare.bindings` holds the setup-page descriptions. Button provisioning (queue DLQ, Workflows, SQLite Durable Object) and the pnpm 12 / Node 24 toolchain on Workers Builds are **(verify on staging in drill)**.

The button points at the repository root, not `apps/gateway`: a subdirectory URL is cloned alone, and the gateway needs `packages/shared` and `apps/dashboard/dist`. Cloudflare rewrites resource names and IDs only in the config it reads, which is why the root config must never carry the maintainers' `database_id`. Turnstile stays out of the root `.dev.vars.example`: its site key is a `vars` entry, and setting only the secret would make login fail closed. One button deploys one production-style instance; staging through the button is out of scope. To test a button change before merge, deploy a branch URL (`https://deploy.workers.cloudflare.com/?url=https://github.com/huongda-group/hookflare/tree/<branch>`) into a scratch account.

## Deploy and smoke

```bash
pnpm deploy:staging
pnpm smoke:staging
# Production equivalents:
pnpm run deploy
pnpm run smoke
```

The deploy script runs **build → restore-point record → migrate → deploy → smoke**. The D1 bookmark is recorded immediately before migrations, after the build, so it is as recent as possible. Missing smoke environment stops it before changes unless `--skip-smoke` is explicit. A gradual version split must be resolved before recording a single rollback target. Git-connected builds that skip smoke still need a separate smoke run afterward.

A successful run writes `.deploy/<timestamp>.json`; keep it. It records the previous/new Worker versions, D1 bookmark and the time it was recorded (`bookmarkAt`), whether the migrate step applied migrations (`migrationsApplied`), the smoke result (`passed` or `skipped`), and manual rollback commands. A failed run exits 1 and prints `rollback:` commands for the steps that started, without writing a record file, so copy them from the output. The script never executes recovery commands. A failure before migration/deployment starts has nothing from those steps to undo.

The Worker rollback (`wrangler rollback <previousVersion>`) is the normal recovery for a failed smoke. The D1 `time-travel restore` command is listed only when migrations were actually applied: wrangler's "No migrations to apply" output means D1 is unchanged and no restore is offered; a failed or unrecognized migrate run is treated as applied. When listed, it follows a `# DESTRUCTIVE` comment line because it discards every D1 write since `bookmarkAt`, including webhooks already accepted with 202. Use it only when the new migrations themselves must be undone, after weighing that loss (see [Path A](#path-a-time-travel)).

Smoke creates/reuses the dedicated `smoke` project, source, and destination, rotates its source secret, sends one signed event, replays it, and verifies both deliveries at the sink. Success is exit 0 with one event ID and two delivery IDs. Use the correct URL variable from the table; the origin must match the selected config. Smoke changes its dedicated resources, so do not use them for business traffic.

To reuse a specific dedicated project, set `HOOKFLARE_SMOKE_PROJECT_ID` for production or `HOOKFLARE_STAGING_SMOKE_PROJECT_ID` for staging. Set it when the dedicated project has been renamed. Without an ID, smoke looks for a unique project named `smoke` and stops if the name is ambiguous.

## Migrations

Use **expand → deploy compatible code → contract in a later release**. Generate migrations through `pnpm db:generate`; never edit applied/generated migrations in place. Add destructive migration declarations to `apps/gateway/migrations/contract.json`, with file, release, and reason.

```bash
node scripts/check-migrations.mjs --base origin/main
pnpm exec wrangler d1 migrations list --remote --config <config>
```

Normally the deploy script applies migrations. A contract migration, Durable Object migration, or incompatible Workflow-class change can make old code unusable: [roll forward](#rollback) instead of assuming Worker rollback is safe.

The migration chain starts at `0000_baseline.sql`; apply it to an empty D1 database. A database whose `d1_migrations` journal does not follow this chain cannot be upgraded in place: use a fresh database for disposable environments and make a separate migration plan for any data you need to keep. The checker fails when a migration already on the base ref is modified or removed (unless listed in `squashed.json`), when `contract.json` is malformed, or when a new migration is destructive without a contract entry. Files: [migrations](../apps/gateway/migrations), [migration checker](../scripts/check-migrations.mjs).

## Rollback

| Situation | Recovery |
| --- | --- |
| Bad code, only backward-compatible expand migrations | Roll back Worker to `previousVersion` |
| Contract/DO/incompatible Workflow change | Roll forward with a fix |
| Corrupted data with an available Time Travel restore point | Evaluate write loss, then restore D1 and compatible code |
| Database lost or no suitable Time Travel point | Restore a verified R2 backup into a new database |

```bash
pnpm exec wrangler rollback <version> --config <config>
```

Use the previous version from the deploy record, then smoke-test the same environment. Worker rollback does **not** undo D1 changes, R2 objects, queue messages, DO migrations, or settings. Record the decision and outcome; a failed smoke is an unresolved incident.

## Backup and restore

Inspect Settings → Storage for backup status or to start a manual run. See [backups and restore](backup-restore.md) for the schedule, defaults, and API. Only one run may be active. Turning the setting off does not stop an active workflow; termination is a separate Workflows action. Only verified backups are recovery candidates, not `expiring` or partial copies.

### Path A: Time Travel

**Restoring loses every write after the restore point, including webhooks already acknowledged with 202.** Confirm the available restore window/bookmark for the actual database and accept the loss before proceeding.

1. Read the deploy bookmark or inspect available state:

   ```bash
   pnpm exec wrangler d1 time-travel info <db-name> --json --config <config>
   ```

2. Control ingress and delivery activity for the recovery window. Pausing destinations alone does not stop intake, and restoring D1 can also restore earlier pause/settings state.
3. Restore and retain the printed undo bookmark:

   ```bash
   pnpm exec wrangler d1 time-travel restore <db-name> --bookmark=<bookmark> --config <config>
   ```

4. Deploy/roll back to compatible Worker code if needed. Verify restored data, run smoke, reconcile secrets and queue activity, then resume traffic deliberately.

### Path B: R2 backup into a new database

The export is **not a point-in-time snapshot**. Missing-parent rows are skipped and reported in `.restore/<backup_id>/orphans.json`; verification is required before cutover.

1. Select a verified backup prefix `d1/YYYY/MM/DD/<backup_id>/` and bucket (`hookflare-backups-staging` or `hookflare-backups`). Create a fresh scratch D1 database. Copy the gateway config beside the original as an uncommitted restore config; set the new database ID/name and a distinct scratch Worker name. Isolate scratch queues, workflows, and other write-capable bindings before deploying it.
2. Prepare exactly the manifest's migrations, not the checkout's entire migration set:

   ```bash
   node scripts/restore-backup.mjs --prefix <backup-prefix> --bucket <backup-bucket> --prepare-migrations
   ```

   Set the restore config's `migrations_dir` to the printed path. If required files are missing, obtain the matching release's migrations before continuing.
3. Apply, restore, and verify:

   ```bash
   pnpm exec wrangler d1 migrations apply DB --remote --config <restore-config>
   node scripts/restore-backup.mjs --prefix <backup-prefix> --bucket <backup-bucket> --config <restore-config>
   node scripts/verify-restore.mjs --prefix <backup-prefix> --config <restore-config>
   ```

   The restore script rejects production targets, known staging targets without an explicit override, non-empty new targets, and mismatched migrations. A scratch drill needs no override. `--dry-run` generates SQL without applying. Interrupted imports resume using `applied.json` for the same database and file hashes (`--from NNNN` starts at a given file); a partial import with uniqueness errors should be restarted in a fresh database. Review orphan counts; verification checks integrity, foreign keys, counts, BLOB totals, and migration parity. Do not proceed on failure.
4. Deploy the isolated scratch Worker and smoke against its own config: `node scripts/smoke.mjs --config <restore-config>`. Its URL variable derives from the Worker name (for example `HOOKFLARE_RESTORE_DRILL_URL`); set matching origin, API token, and sink URL. Do not use `pnpm smoke:staging` to claim the scratch Worker was tested.
5. Cut over only after verification and traffic coordination. Retain rollback material until acceptance; remove scratch resources after the drill.

Neither restore path restores R2 payloads or Worker secrets. Missing payload objects remain `payload_missing`; post-bookmark archives may remain in R2 but disappear from D1 listings. Reconcile them separately. Restored encrypted configuration works with its matching [encryption key](#secrets); source/destination secrets need rotation only when absent, compromised, or reverted to an obsolete value.

## Secrets

- Keep `SECRETS_KEY` outside the database backup in the password manager. Losing it makes encrypted source/destination/channel configuration unreadable. `HOOKFLARE_API_TOKEN` belongs on the automation runner, not in Worker vars or docs.
- Rotate exposed source/destination secrets through their dashboard actions or `POST /api/admin/v1/{sources|destinations}/:id/rotate-secret`. Update the provider/backend, account for the selected grace period and the 30-second source cache, and verify old credentials are rejected afterward.
- For encryption-key rotation, retain the old key as `SECRETS_KEY_PREVIOUS` while re-encrypting/re-entering stored configuration under the new key. Remove the previous key only after old ciphertext is no longer needed.
- A restore may revive old credentials, sessions, or token state. Revoke/re-rotate as necessary and verify access after recovery. Never put secret values in drill records.

## Monitoring

| Probe | Expected | Target interval |
| --- | --- | --- |
| `GET /healthz` | 200, `status: ok` | 1 minute, at least two regions |
| `POST /in/<canary-source>` with wrong HMAC | 401 | 5 minutes |
| `GET /login` | 200 | 15 minutes |

Use a dedicated HMAC canary source pointing to the sink; the invalid signature must not create an event. Notify after two consecutive failures, and record actual intervals if the monitor cannot meet the targets. `/healthz` returns `503` with `status: degraded` and `reason: jobs_stale` when the reconcile heartbeat is more than five minutes old, or when no reconcile beat exists five minutes after the first heartbeat of any job, and `reason: d1_unavailable` when the D1 probe fails. A `200` with `reason: jobs_unknown` means no heartbeat has been written yet; it is not proof that scheduled jobs have run. Health/login probes do not replace delivery smoke.

Also watch these log signals in Workers Logs: `ingress.request_log_failed` (a request-log write failed; ingress responses are unaffected) and `ingress_log.purge_failed` (the retention purge failed; the table keeps growing until it recovers). See [requests](requests.md).

## Incidents

Start with `/healthz`, the latest deploy record, and `pnpm exec wrangler tail --config <config>`. Admin API paths below use `/api/admin/v1`. Close an incident only after the affected behavior recovers, not just after an action succeeds.

| Signal | Check and action | Recovery evidence |
| --- | --- | --- |
| Consecutive failures / slow destination | Inspect attempts and URL/signature/timeout; pause the affected destination, repair the backend/config, test, resume | Fresh successful deliveries |
| `new_dead` | Repair cause, then replay eligible failed/dead deliveries through Failures with a reason; resume only releases paused work | New replay deliveries succeed; original history retained |
| `stuck_pending` / queue backlog | Check consumer logs, queue bindings, reconciler, D1, and destination states; resume paused work only after recovery | Backlog and delivery latency fall |
| Ingress 5xx / D1 overloaded | Correlate request IDs and D1/queue errors; stop competing benchmark/manual load; evaluate recent deploy with rollback table | Valid ingress accepted, health and queue recover |
| `d1_storage` | Review retention and archive workflow health; preview retention changes before saving; repair/start archive workflow | Verified purge progresses and headroom improves |
| `archive_stuck` | Inspect failed/building/verified batches, workflow status, R2/D1 errors; repair dependency and retry through archive run controls | Eligible batch completes verification/purge |
| `backup_stale` | Inspect backup summary, enabled state, workflow and bucket errors; repair and run backup | Fresh verified backup |
| `jobs_stale` / health down | Check cron config, Worker route/version, logs, and D1 probe; redeploy correct config or use rollback decision | Two monitor polls pass and jobs advance |
| Secret exposure | Identify affected credentials and audit changes; rotate using Secrets section | New credential works; old one rejected |
| Platform outage | Check provider status and account notices; avoid unrelated destructive changes; inspect backlog after recovery | Health, deliveries, archive and backup jobs recover |

### Account lockout

If any admin session/token works, reset the target password or correct their role or disabled state in Settings → Users, and fix SSO providers and their email allowlists in Settings → SSO. Admin password resets, removing an address from an allowlist, disabling or deleting a provider, and Unlink SSO in Settings → Users revoke the affected users' sessions and API tokens; reissue automation credentials deliberately. Unlinking or deleting a provider unbinds the old identity, and only enabled admins with a password (only while password login is allowed, not while SSO only is on) or live SSO access count toward the last-admin rule, so the dashboard refuses a change that would leave no admin able to sign in.

If the provider is temporarily down, password users keep working and SSO users wait; do not reconfigure anything. While SSO only is on, password users cannot sign in either.

**Break-glass when SSO-only mode locks everyone out (verify on staging in drill).** If SSO only is on and the identity provider is unusable, delete the setting row so password login is allowed again. If no admin still has a known password, write one with the `set-password.sql` script in the paragraph below that begins "If no admin can sign in", then sign in with it. Sessions and API tokens revoked when the mode was turned on stay revoked.

```bash
pnpm exec wrangler d1 execute DB --remote --config apps/gateway/wrangler.jsonc --command "DELETE FROM settings WHERE key = 'password_login'"
```

Use `wrangler.staging.jsonc` for staging. A missing row means password login is allowed.

If no admin can sign in, write a password hash onto an admin row through a SQL file, then sign in with the password and fix providers in the dashboard. Record a recovery point, keep the Worker URL private until the new admin exists, and complete setup before exposing the URL. Prefer a throwaway password and rotate it right after recovery. The script below writes the statement to a file in the project's PBKDF2-SHA256 format, so the hash's `$` separators never pass through a shell; replace the arguments:

```bash
node -e "const [,u,p]=process.argv;const c=require('node:crypto');const s=c.randomBytes(16);const k=c.pbkdf2Sync(p,s,100000,32,'sha256');const h=['pbkdf2-sha256','100000',s.toString('base64'),k.toString('base64')].join(String.fromCharCode(36));require('node:fs').writeFileSync('set-password.sql','UPDATE users SET password_hash = '+String.fromCharCode(39)+h+String.fromCharCode(39)+', password_changed_at = '+Date.now()+' WHERE username = '+String.fromCharCode(39)+u.replaceAll(String.fromCharCode(39),String.fromCharCode(39,39))+String.fromCharCode(39)+';')" '<admin-username>' '<new-password>'
pnpm exec wrangler d1 execute <db-name> --remote --config <config> --file set-password.sql
rm set-password.sql
```

If all admin access is lost and no SSO recovery applies, inspect usernames, roles, disabled state, and whether a password exists without dumping hashes. Last-resort onboarding recovery clears all password hashes, so every user loses login access: record a recovery point, keep the Worker URL private until the new admin is created, and explicitly choose this account-wide action before running `UPDATE users SET password_hash = NULL`. Create the admin through `/setup`, restore user passwords, revoke old sessions and tokens, and verify real admin access. There is no token-based recovery — back up D1 or reset credentials directly in the database.

To move to a new issuer, create a new provider (issuers are immutable). To rotate a client secret, edit the provider in Settings → SSO. Disabling or deleting a provider, removing an allowlist email, or unlinking a user signs the affected users out and revokes their tokens immediately. See [login](login.md), [users](users.md), and [single sign-on](sso.md).

## Drills

| Acceptance | Status |
| --- | --- |
| Staging setup, rollback, restore A/B, monitoring/canary | Pending — no live evidence recorded |
| Throughput benchmark and recommended limits | Pending — no results recorded |
| Production-readiness rollout | Pending — no acceptance recorded |

Record dated results here when performed: UTC times, environment, versions, restore point/backup prefix, exit codes, smoke event/delivery IDs, orphan counts, surprises, and corrective actions; never token values. Rollback must demonstrate failing smoke then successful recovery. Restore must demonstrate data verification plus smoke and record recovery time (RTO) and lost-data window (RPO). Monitoring must demonstrate notification and recovery. Use scratch resources for production backup drills.

Implementation references: [deploy](../scripts/deploy.mjs), [smoke](../scripts/smoke.mjs), [restore](../scripts/restore-backup.mjs), [verify restore](../scripts/verify-restore.mjs). Business behavior: [operations](operations.md), [archives](archives.md), [backup/restore](backup-restore.md), [alerts](alerts.md).
