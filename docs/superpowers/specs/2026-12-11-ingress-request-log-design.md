# Ingress request log — design

Status: proposed (awaiting approval). Reviewed by a builder check; open questions resolved. Date: 2026-12-11.

## Intent and why

Today only a stored event leaves a trace in D1 (a `webhook_events` row: the `202` path, plus the `503 enqueue_failed` path where the event is stored and the reconciler enqueues it later). Every other ingress outcome — duplicate (`200 {"duplicate": true}`), `401`, `413`, `400`, `429`, `503` — is visible only as a `logger.info` line in Workers Logs. An operator who sends a request that "succeeds" but produces no new event (for example a Sepay test payload with `"id": 0`, deduplicated against an older event) has no way to see what happened from the dashboard.

The request log records every inbound request to a known, active source so that the dashboard answers "what happened to the request I just sent?" without opening Workers Logs.

Success: for any request that reached a real source, the operator finds it on a dashboard page within seconds, with its outcome, the HTTP status Hookflare returned, the reason (for rejections), the redacted request headers, and a link to the event it created or duplicated.

## Goals

- Record one row per inbound request to an existing, active source, for every outcome: `accepted`, `duplicate`, `unauthorized`, `payload_too_large`, `invalid_request`, `unavailable`.
- Record `rate_limited` in aggregated form (bounded writes, approximate count).
- Show the log on a new dashboard page `/requests`, scoped to the active project, with filters.
- Show on event detail how many times the event was received (initial + duplicates), linking to the matching requests.
- Delete rows after a configurable retention.

## Non-goals

- Storing request bodies (accepted bodies already live with the event; rejected/unauthenticated bodies are attacker-controllable and are never stored).
- Logging requests to unknown, disabled, or malformed source IDs (`404`). These stay in Workers Logs only.
- Archiving log rows to R2. Rows are hard-deleted after retention.
- Logging outbound delivery requests (already covered by `delivery_attempts`).
- Alerting on reject spikes, realtime streaming, search inside headers.

## Anti-goals

- The log must never change an ingress response, its status, or its timing guarantees. The invariant "`202` only after D1 (+R2) and `QUEUE.send` succeed" is untouched; a log write failure is logged and swallowed.
- The log must not let an unauthenticated caller create unbounded D1 writes or unbounded row sizes. Hence no `404` rows, aggregated `429` rows, a per-minute cap on full rows for `401`/`400`/`413`, and an 8 KB cap on stored headers.
- No request body, credential, or secret ever lands in the log.

## Constraints

- `ingress/` must not import from `admin/`.
- Data access through Drizzle in `core/db/`; the write path gets its dependencies from `Deps`. A new `Deps` seam is needed to schedule background work (`waitUntil`) so tests can inject and await it.
- Migration is additive (new table, new indexes); generated with `pnpm db:generate`, never hand-edited; must pass `scripts/check-migrations.mjs`.
- 100% coverage for gateway, dashboard, `scripts/lib`.
- Cost: each accepted request now costs one extra D1 write (event+delivery batch, plus one log insert). Acceptable at current volume; documented in the feature page.

## Approaches considered

1. **D1 table, one insert per request via `waitUntil`, per-isolate throttle for `429`** — chosen. Uses the existing stack (Drizzle, cursor pagination, scheduled cleanup, dashboard table components). Trade-off: the `429` count is approximate because an isolate may be recycled before it flushes.
2. **Workers Analytics Engine** — rejected. Cheap writes at volume, but the dashboard would need a Cloudflare API token to query the SQL API, retention is fixed (~3 months), blobs are size-limited so redacted headers don't fit well, and sampling hides individual requests.
3. **Separate log queue with batched consumer inserts** — rejected for now. Fewer D1 writes, but a new binding, delayed visibility, and still one `QUEUE.send` per request. Worth revisiting only at much higher traffic.

## Design

### What is recorded

A row is written once the source bundle is loaded and the source and its project are active — i.e. for every ingress response after the `404 not_found` checks. Requests that end before that point (invalid ID, unknown/disabled source, source lookup `503`) are not recorded.

| Outcome | HTTP | When | `event_id` | `reason` |
|---|---|---|---|---|
| `accepted` | 202 | event stored (and enqueued, or stored paused) | new event | null |
| `duplicate` | 200 | provider event ID already stored for this source (either pre-check or after a failed insert) | existing event | null |
| `unauthorized` | 401 | signature/token verification failed | null | the verifier's failure reason: `missing_secret`, `missing_header`, `bad_prefix`, `bad_encoding`, `mismatch` |
| `payload_too_large` | 413 | body over the cap | null | `too_large` |
| `invalid_request` | 400 | body read failed | null | `body_read_failed` |
| `rate_limited` | 429 | ingress limiter rejected | null | null (aggregated row, see below) |
| `unavailable` | 503 | limiter error, duplicate lookup error, R2 put error, store error, or enqueue error | new event only for `enqueue_failed` (event is stored and the reconciler enqueues it later) | `limiter_failed`, `lookup_failed`, `r2_put_failed`, `store_failed`, `enqueue_failed` |

### Table `ingress_requests`

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | new ID prefix `req` (ULID, time-ordered) |
| `project_id` | text, not null | FK `projects.id` |
| `source_id` | text, not null | FK `sources.id` |
| `received_at` | integer ms, not null | for aggregated `429` rows: start of the window |
| `outcome` | text enum, not null | values above |
| `http_status` | integer, not null | status Hookflare returned |
| `reason` | text, nullable | short machine reason |
| `event_id` | text, nullable | **no FK**: events are archived/purged independently; the UI shows "event no longer in hot storage" when it is gone |
| `provider_event_id` | text, nullable | extracted only after successful verification (never for `401`/`413`/`400`/`429`) |
| `headers_json` | text JSON, nullable | `storableHeaders()` output (same redaction as events), capped at 8 KB serialized; null for aggregated rows |
| `headers_truncated` | integer boolean, not null, default 0 | 1 when headers were dropped to fit the 8 KB cap |
| `content_type` | text, nullable | |
| `size_bytes` | integer, nullable | known only after the body was read |
| `payload_sha256` | text, nullable | only when the body was read and hashed (`accepted`, `duplicate`, and the post-hash `unavailable` cases); the builder may hash on the duplicate path if it is not hashed today |
| `count` | integer, not null, default 1 | >1 only for aggregated rows (`429`, and overflow `401`/`400`/`413`) |
| `aggregated` | integer boolean, not null, default 0 | 1 for aggregated rows; the UI shows "≥ N" for them |

Indexes: `(project_id, received_at desc, id desc)` for the list; `(source_id, received_at)`; `(event_id)`; `(received_at)` for retention.

### Write path

- `Deps` gains a background-work seam (e.g. `defer(promise)`), backed by `executionCtx.waitUntil` in production and by a collected promise list in tests. `createDeps(env)` currently receives only `env` and is called from the Hono middleware, the `AppOptions.createDeps` test hook, and the `queue`/`scheduled` handlers in `index.ts`; its signature must change to accept the execution context (the queue and scheduled handlers pass their own `ctx`), and the test hook must expose the collected promises so tests can await them.
- The ingress handler builds the log row next to each response it returns after the source check, and hands the insert to `defer`. The response never awaits the insert. Insert errors are logged as `ingress.request_log_failed` with the source ID and outcome, never rethrown.
- Existing `logger.info`/`logger.error` lines stay as they are.

### Bounding unauthenticated writes

Decided with the user (option a): unauthenticated outcomes keep full rows for debugging up to a cap, then aggregate.

- `401`, `400`, `413`: per isolate, per source, per 60-second window, the first 20 requests each get a full row (with capped headers). Further requests of any of these outcomes in the same window go into one aggregated row per outcome, handled exactly like `429` below.
- `429`: always aggregated (no full rows).
- Header cap: headers are serialized after redaction; if the JSON exceeds 8 KB, headers are dropped in descending order of value size until it fits, and `headers_truncated = 1`. - Post-verification outcomes (`accepted`, `duplicate`, `unavailable`) are not capped: they are already bounded by the limiter plus a valid signature/token.

### Aggregated rows

- Per isolate, a module-level map keyed by `(source_id, outcome)` holds `{ rowId, windowStart, pending, lastFlush }` for a 60-second window.
- First aggregated request for a key in a new window: insert a row with `count = 1`, `aggregated = 1`, `headers_json = null` immediately.
- Later requests for that key in the same window increment `pending`; a flush (`UPDATE count = count + pending`) happens at most once every 10 seconds per source per isolate, triggered by the next request for that key. A new window flushes the old remainder first (best effort).
- Result: per source per isolate per minute, at most 20 full rows plus ~7 writes per aggregated outcome (4 outcomes), regardless of attack volume; aggregated counts are a lower bound. The UI labels them "≥ N".

### Retention

- New storage setting `ingress_log_retention_days`, integer 1–90, default 14, added to `storageSettingsSchema` with `.default(14)` so existing stored settings rows still parse (same pattern as `backup_enabled`).
- Cleanup runs on the existing `RECONCILE_CRON` (every minute), next to `purgeExpiredSessions`: delete rows with `received_at` older than the retention in chunks of 1,000 (select-ids-then-delete, like `purgeExpiredSessions`), looping until a chunk is short or 10 chunks are done. Ceiling: 10,000 rows/minute (~14.4M/day), well above the bounded write rate below. Logged as `ingress_log.purged { count }`. Hard delete, no archive, no per-row audit. (Decided during review: the earlier draft cited `ROLLUP_CRON` and a loop that `purgeExpiredSessions` does not have.)
- Settings → Storage shows the new field; changing it is audited by the existing settings audit.

### Backups

The nightly R2 backup dumps every table, so `ingress_requests` is included automatically. A path-B restore restores it; since `event_id` has no FK, no orphans are reported for it. `project_id`/`source_id` follow the normal parent-first ordering.

### Admin API

- `GET /api/admin/v1/requests` — `events.read`. Filters: `project_id`, `source_id`, repeatable `outcome`, `event_id`, `from`/`to` on `received_at`, `limit`, `cursor`. Newest first, cursor pagination like events. Rows omit `headers`.
- `GET /api/admin/v1/requests/:id` — `events.read`, `project_id` scope; returns the full row including headers.
- `GET /api/admin/v1/events/:id` gains `request_count`: log rows with this `event_id` and outcome `accepted` or `duplicate` (not `unavailable/enqueue_failed`). It only covers requests still inside log retention, so it can undercount for older events and for events received before this feature shipped.
- Shared zod schemas and types in `packages/shared`.

### Dashboard

- New nav item **Requests** next to Events; route `/requests`, active-project scoped like `/events` (switching project clears the source filter).
- Filters: source, outcome (multi-select), time range, event ID. Columns: Received, Source, Outcome badge, HTTP, Reason, Event (link, or "—"), Provider ID, Size, Count ("≥ N" for `rate_limited`).
- Row click opens a detail panel with the redacted headers, sha256, and a link to the event (or "event no longer in hot storage" when the event lookup is `404`).
- Event detail shows "Received N times in the last {retention} days" linking to `/requests?event_id=…` when `request_count > 1`. Log retention is deliberately not tied to hot retention: the log is debug data and may be shorter.
- Empty state explains that requests to unknown or disabled sources are not recorded.

```
Requests                                   [Source ▾] [Outcome ▾] [Last 24h ▾]
Received   Source           Outcome        HTTP  Reason          Event
10:42:01   Payment - Sepay  duplicate      200                   evt_01M9GK…
10:41:55   Payment - Sepay  unauthorized   401   mismatch        —
10:40:00   app-teranest     rate_limited   429                   —          ≥ 37
```

### Documentation

- New feature page `docs/requests.md` (business rules, design, boundaries, source/test links) and a row in `docs/README.md`.
- Update `docs/sources.md` (ingress outcomes are now logged), `docs/events.md` (request count on detail), `docs/settings.md` and `docs/archives.md` (new retention), `docs/architecture.md` (data model), `docs/users.md` if the permission table lists pages.
- Public HĐG page `../com/app/routes/opensource-hookflare.tsx` features list (VI/EN) and its test, plus `../com/docs/open-source.md`.
- No `README.md` change (no new env vars or bindings).

## Left to the builder

- Exact module layout (`core/db/ingress-requests.ts`, `ingress/request-log.ts`, admin route file), naming of the `Deps` seam.
- The exact `verify_failure` reason strings (reuse what verifiers already return).
- Throttle constants (60 s window, 10 s flush, 20 full rows, 8 KB) may be tuned if tests show a simpler equivalent with the same bound.
- Dashboard component reuse (`CursorTable`, `TimeRangeFilter`, `StatusBadge` or a new `OutcomeBadge`).
- Whether hashing on the duplicate path is worth it; if not, `payload_sha256` stays null for duplicates.
