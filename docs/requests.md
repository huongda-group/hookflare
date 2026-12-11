# Ingress request log

[Documentation index](README.md)

## Business rules and current behavior

The request log answers "what happened to the request I just sent?" for any request that reached a real source. An [event](events.md) only exists for an accepted payload; every other ingress outcome (a duplicate, a rejected signature, an oversized body) would otherwise be visible only in Workers Logs. The log records one row per inbound request to an existing, active source, with the outcome, the HTTP status Hookflare returned, a reason for rejections, the redacted request headers, and a link to the event it created or deduplicated. Ingress order and responses are defined in [sources](sources.md) and the [wire contract](contract.md); the log never changes them.

| Outcome | HTTP | Recorded when | Reason |
| --- | --- | --- | --- |
| `accepted` | 202 | The event is stored (enqueued, or held as `paused`) | none |
| `duplicate` | 200 | The provider event ID already exists for the source | none |
| `unauthorized` | 401 | Signature or token verification failed | the verifier reason, such as `missing_secret`, `missing_header`, `bad_prefix`, `bad_encoding`, `mismatch` |
| `payload_too_large` | 413 | The body is over the source's limit | `too_large` |
| `invalid_request` | 400 | The body could not be read | `body_read_failed` |
| `rate_limited` | 429 | The per-source rate limit rejected the request | none |
| `unavailable` | 503 | A dependency failed after the source was loaded | `limiter_failed` (the rate-limiter binding threw), `lookup_failed` (the duplicate lookup failed), `r2_put_failed`, `store_failed`, `enqueue_failed` |

For `enqueue_failed` the event is stored and the reconciler enqueues it later (see [delivery](delivery.md)), so that row links to the event. Accepted and duplicate rows carry the event link and the provider event ID, which is only read after verification and is therefore never set on rejected rows.

Requests that end before the source and its project are confirmed active leave no row: an unknown or disabled source or project (`404`) and a failed source lookup (`503`, which is distinct from the `lookup_failed` duplicate-lookup row) stay in Workers Logs only.

Stored fields never include a request body. Headers are redacted with the same rules as stored events (see [sources](sources.md)) and the serialized JSON is capped at 8 KB; when it is larger, the headers with the largest values are dropped first and the row is marked `headers_truncated`. Rows also keep the content type, the size and SHA-256 of the body when it was read, and the received time.

Unauthenticated callers cannot create unbounded writes. Per source and per isolate, the first 20 `unauthorized`, `invalid_request`, `payload_too_large`, and `unavailable` with reason `limiter_failed` requests in a 60-second window share one budget and get full rows. Later ones in the window, and every `rate_limited` request, are folded into one aggregated row per source and outcome (per reason for `limiter_failed`), which has no headers and starts at the window start. Aggregated rows have no reason, except `limiter_failed`, whose reason is fixed by its aggregate. The content type is stored truncated to 256 characters. Aggregated counts are flushed at most every 10 seconds, and only when a later request for the same row arrives: requests counted after the last flush are never written when traffic to that row stops, when a new window starts before the row's insert has finished, or when the isolate is recycled. An aggregated `count` is therefore a lower bound, and the UI shows it as "≥ N". The other `unavailable` reasons and the `accepted` and `duplicate` outcomes happen after verification, so they are bounded by the limiter and a valid credential and are not capped.

Rows are written in the background after the response is chosen. A failed log write is logged as `ingress.request_log_failed` and never changes the status or timing of the ingress response; the `202` invariant is untouched. Each full row costs one insert, and D1 bills index updates as rows written, so an insert counts as the row plus its 4 indexes. The purge removes at most 10,000 rows per minute, so a sustained rate above roughly 167 logged requests per second grows the table faster than retention shrinks it.

Retention is `ingress_log_retention_days` in the storage settings: 1 to 90 days, default 14 (see [settings](settings.md)). The minute reconcile cron deletes expired rows in chunks of 1,000, at most 10 chunks per run, and logs `ingress_log.purged`; a failure is logged and does not stop other jobs. Rows are hard-deleted: they are not [archived](archives.md) and the retention is independent of hot event retention. The table is part of the nightly [backup](backup-restore.md); `event_id` has no foreign key, so a purged or archived event never blocks a row.

## Design and interaction

API prefix `/api/admin/v1/requests`, readable with `events.read`: GET collection with filters `project_id`, `source_id`, repeatable `outcome`, `event_id`, `from`/`to` on received time, and cursor pagination, newest first; list rows omit headers. GET `/:id` returns the full row including headers. `GET /api/admin/v1/events/:id` adds `request_count`, the number of `accepted` and `duplicate` rows for the event. It only covers requests still inside the log retention, so it undercounts older events and events received before the log existed.

Monitor → Requests (`/requests`) is scoped to the active project. Filters are source, outcome, time range, and event ID; columns show received time, source, outcome, HTTP status, reason, event, provider ID, size, and count. Selecting a row opens a panel with the redacted headers and the body hash, and a link to the event, or a note that the event is no longer in hot storage. The empty state says that requests to unknown or disabled sources are not recorded. Event detail shows "Received N times recently" until the settings load or if they fail to load, and "Received N times in the last D days" afterwards, when N is greater than 1, linking to the requests of that event. An event ID filter that does not start with `evt_` is not sent; the form shows a hint instead.

## Ideas, boundaries, and open work

Request bodies of rejected requests, `404` requests, header search, alerts on reject spikes, and realtime streaming are not part of the log. Rows are never archived to R2, and outbound delivery requests are not logged here because [delivery](delivery.md) attempts already record them.

The log is a D1 table written once per request in the background. Workers Analytics Engine was rejected: the dashboard would need a Cloudflare API token to query it, its retention is fixed, its blobs are too small for redacted headers, and sampling hides individual requests. A separate log queue with batched consumer inserts was rejected for now: it needs a new binding, delays visibility, and still costs one `QUEUE.send` per request; it is only worth revisiting at much higher traffic.

## Source and verification entry points

The files below define this behavior and its tests.

- [apps/gateway/src/ingress/request-log.ts](../apps/gateway/src/ingress/request-log.ts)
- [apps/gateway/src/ingress/route.ts](../apps/gateway/src/ingress/route.ts)
- [apps/gateway/src/core/db/ingress-requests.ts](../apps/gateway/src/core/db/ingress-requests.ts)
- [apps/gateway/src/admin/routes/requests.ts](../apps/gateway/src/admin/routes/requests.ts)
- [apps/gateway/src/jobs/scheduled.ts](../apps/gateway/src/jobs/scheduled.ts)
- [packages/shared/src/admin.ts](../packages/shared/src/admin.ts)
- [apps/dashboard/src/pages/RequestsPage.tsx](../apps/dashboard/src/pages/RequestsPage.tsx)
- [apps/dashboard/src/components/RequestFilters.tsx](../apps/dashboard/src/components/RequestFilters.tsx)
- [apps/dashboard/src/components/RequestDetailPanel.tsx](../apps/dashboard/src/components/RequestDetailPanel.tsx)
- [apps/gateway/tests/ingress/request-log.test.ts](../apps/gateway/tests/ingress/request-log.test.ts)
- [apps/gateway/tests/ingress/route.test.ts](../apps/gateway/tests/ingress/route.test.ts)
- [apps/gateway/tests/core/db/ingress-requests.test.ts](../apps/gateway/tests/core/db/ingress-requests.test.ts)
- [apps/gateway/tests/admin/requests.test.ts](../apps/gateway/tests/admin/requests.test.ts)
- [apps/gateway/tests/jobs/scheduled.test.ts](../apps/gateway/tests/jobs/scheduled.test.ts)
- [apps/dashboard/tests/pages/RequestsPage.test.tsx](../apps/dashboard/tests/pages/RequestsPage.test.tsx)
- [apps/dashboard/tests/components/RequestDetailPanel.test.tsx](../apps/dashboard/tests/components/RequestDetailPanel.test.tsx)
