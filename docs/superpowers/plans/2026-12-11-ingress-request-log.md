# Ingress Request Log Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record every inbound request to a known, active source in a D1 table `ingress_requests` and show it on a new dashboard page `/requests`.

**Architecture:** The ingress handler builds one log entry per response after the source check and hands the insert to a new `Deps.defer` seam (`waitUntil`), so the response never waits on it. A per-isolate throttle caps full rows for unauthenticated outcomes and aggregates the overflow and all `429`s into counted rows. A minute cron purges rows past `ingress_log_retention_days`; a new admin route and dashboard page read the table.

**Tech Stack:** Cloudflare Workers, Hono, D1 + Drizzle, zod (`packages/shared`), React + TanStack Router/Query, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-11-ingress-request-log-design.md`

## Global Constraints

- No comments of any kind in code (AGENTS.md §1–3); the only exception is a required tool directive.
- 100% lines/branches/functions/statements coverage (gateway, dashboard); run `pnpm test:coverage` before the final commit.
- Never hand-edit `apps/gateway/migrations/*` or `routeTree.gen.ts`; generate with `pnpm db:generate` / the Vite router plugin.
- `ingress/` must not import from `admin/`.
- Log writes never change an ingress response; failures are logged as `ingress.request_log_failed` and swallowed.
- No request body is ever stored; headers go through `storableHeaders()` and are capped at **8 KB** serialized.
- No row for `404` (invalid/unknown/disabled source) or for the source-lookup `503`.
- Unauthenticated outcomes `unauthorized` / `invalid_request` / `payload_too_large`: at most **20** full rows per source per isolate per **60 s** window (shared across the three); overflow aggregates per outcome. `rate_limited` always aggregates. Aggregated rows flush at most every **10 s** per key.
- `ingress_log_retention_days`: integer **1–90**, default **14**. Purge on `RECONCILE_CRON`, chunks of **1,000**, max **10** chunks per run.
- Permission for both new admin routes: `events.read`.
- Work on branch `feat/ingress-request-log` in the current checkout (no worktrees). Never stage `CLAUDE.md`, `AGENTS.md` edits, or `.claude/`; run `git diff --cached --name-only` before every commit. No Claude attribution in commit messages.

## Review Focus

1. **D1 down during the log insert** → ingress still returns the same status/body as without logging (tested in Task 5).
2. **Signature-failure flood (>20 `401` in a minute)** → exactly 20 full rows, then one aggregated `unauthorized` row whose `count` grows; a new window starts fresh (Task 4).
3. **Oversized headers (e.g. 50 × 1 KB custom headers)** → stored JSON ≤ 8,192 bytes, valid JSON, `headers_truncated = 1`, largest values dropped first (Task 4).
4. **Event archived/purged after its request was logged** → request detail still returns `event_id`; dashboard shows "Event no longer in hot storage" when `/events/:id` is 404 (Task 8).
5. **Stored storage settings from before the feature (no `ingress_log_retention_days`)** → parse with default 14; purge uses 14 days (Task 1 and Task 6).

---

### Task 1: Shared contract, settings field, ID prefix

**Files:**
- Modify: `packages/shared/src/admin.ts` (near `eventSearchQuery` ~L371, `EventSummary` ~L470, `WebhookEvent` ~L261, `storageSettingsSchema` ~L824, `DEFAULT_STORAGE_SETTINGS` ~L843)
- Modify: `apps/gateway/src/core/ids.ts` (`ID_PREFIXES`)
- Test: `packages/shared/tests/admin.test.ts`, `apps/gateway/tests/core/ids.test.ts`

**Interfaces:**
- Produces (shared):
  - `INGRESS_OUTCOMES = ["accepted","duplicate","unauthorized","payload_too_large","invalid_request","rate_limited","unavailable"] as const`; `type IngressOutcome`
  - `ingressRequestSearchQuery` (zod): `project_id?`, `source_id?`, `outcome?: IngressOutcome[]`, `event_id?` (`startsWith("evt_")`, max 64), `from?`, `to?`, `limit` (pageLimit), `cursor?`
  - `type IngressRequestSummary = { id; project_id; source_id; received_at: number; outcome: IngressOutcome; http_status: number; reason: string|null; event_id: string|null; provider_event_id: string|null; content_type: string|null; size_bytes: number|null; count: number; aggregated: boolean }`
  - `type IngressRequest = IngressRequestSummary & { headers: Record<string,string>|null; headers_truncated: boolean; payload_sha256: string|null }`
  - `WebhookEvent` gains `request_count: number`
  - `storageSettingsSchema` gains `ingress_log_retention_days: z.number().int().min(1).max(90).default(14)`; `DEFAULT_STORAGE_SETTINGS.ingress_log_retention_days = 14`
- Produces (gateway): `"req"` in `ID_PREFIXES`

- [ ] **Step 0: Create the branch**

```bash
git switch -c feat/ingress-request-log
```

- [ ] **Step 1: Write failing tests**

In `packages/shared/tests/admin.test.ts`:
- `"storage settings default ingress_log_retention_days to 14 when missing"`: parse an object with every current field but no `ingress_log_retention_days` → `.ingress_log_retention_days === 14`.
- `"storage settings reject ingress_log_retention_days outside 1..90"`: `0` and `91` fail, `1` and `90` pass.
- `"ingress request search accepts repeated outcomes and rejects unknown ones"`: `{ outcome: ["duplicate","unauthorized"] }` passes; `{ outcome: ["nope"] }` fails; `{ event_id: "dlv_x" }` fails.

In `apps/gateway/tests/core/ids.test.ts`: `"accepts the req prefix"` → `isId(newId("req"), "req") === true`.

- [ ] **Step 2: Run and see them fail**

Run: `pnpm --filter @hookflare/shared exec vitest run tests/admin.test.ts && pnpm --filter gateway exec vitest run tests/core/ids.test.ts`
Expected: FAIL (unknown key / unknown prefix).

- [ ] **Step 3: Implement the shared additions and the `req` prefix as listed in Interfaces**

- [ ] **Step 4: Run tests and typecheck**

Run: the Step 2 command, then `pnpm typecheck`
Expected: tests PASS. Typecheck fails only where `WebhookEvent` now needs `request_count` (fixed in Task 7). If that blocks, make `request_count` optional in this task and tighten it to required in Task 7.

- [ ] **Step 5: Commit**

```bash
git add packages/shared apps/gateway/src/core/ids.ts apps/gateway/tests/core/ids.test.ts docs/superpowers
git commit -m "feat(shared): ingress request log contract and retention setting"
```

---

### Task 2: Table, migration, DB module

**Files:**
- Modify: `apps/gateway/src/core/db/schema.ts` (add `INGRESS_OUTCOMES` re-export or import from shared, consistent with how `DELIVERY_STATUSES` is declared there; add table after `deliveries`)
- Create (generated): `apps/gateway/migrations/<next>_*.sql` via `pnpm db:generate`
- Create: `apps/gateway/src/core/db/ingress-requests.ts`
- Test: `apps/gateway/tests/core/db/ingress-requests.test.ts`

**Interfaces:**
- Produces table `ingressRequests` (`ingress_requests`): columns exactly as spec §Table, plus `headersTruncated` (`integer mode boolean`, default false) and `aggregated` (`integer mode boolean`, default false). FKs: `project_id → projects.id`, `source_id → sources.id`; **no FK on `event_id`**. Indexes: `ingress_requests_project_received_idx (project_id, received_at, id)`, `ingress_requests_source_received_idx (source_id, received_at)`, `ingress_requests_event_idx (event_id)`, `ingress_requests_received_idx (received_at)`.
- Produces in `ingress-requests.ts`:
  - `type NewIngressRequest = typeof ingressRequests.$inferInsert`
  - `insertIngressRequest(db: Db, row: NewIngressRequest): Promise<void>`
  - `addIngressRequestCount(db: Db, id: string, delta: number): Promise<void>` (`count = count + delta`)
  - `searchIngressRequests(db: Db, f: { projectId?; sourceId?; outcomes?: IngressOutcome[]; eventId?; from?; to?; after?: { at: number; id: string }; limit: number })`: returns rows without `headersJson`, newest first (`received_at desc, id desc`), `limit + 1` rows (same contract as `searchEvents`)
  - `getIngressRequest(db: Db, id: string, projectId?: string)`: returns the full row or null
  - `countEventRequests(db: Db, eventId: string): Promise<number>`: counts outcomes `accepted` and `duplicate` only
  - `purgeExpiredIngressRequests(db: Db, cutoff: number, chunk = 1000, maxChunks = 10): Promise<number>`: loop select-ids-then-delete (as in `purgeExpiredSessions`) until a chunk is short or `maxChunks` is reached; returns the total deleted

- [ ] **Step 1: Write failing tests** in `ingress-requests.test.ts` (use `testDeps()` + `seedPipeline()`):
  - `"inserts and reads back a full row including headers"`
  - `"search filters by project, source, outcomes, event, and time range"`
  - `"search paginates newest first with the after cursor"`: insert 3 rows at T0, T0, T0+1; with `limit: 2` get 3 rows back (limit+1), in order T0+1, then the two T0 rows by `id desc`
  - `"getIngressRequest scopes by project"`: another project's ID returns null
  - `"countEventRequests counts accepted and duplicate only"`: 1 accepted + 2 duplicate + 1 `unavailable` with the same `event_id` → 3
  - `"addIngressRequestCount increments count"`
  - `"purge deletes only rows older than the cutoff, in bounded chunks"`: 25 old + 2 fresh rows; `purge(db, cutoff, 10, 2)` → 20, then `purge(db, cutoff, 10, 2)` → 5, fresh rows remain

- [ ] **Step 2: Run and see them fail**

Run: `pnpm --filter gateway exec vitest run tests/core/db/ingress-requests.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Add the table to `schema.ts`, run `pnpm db:generate`, implement `ingress-requests.ts`**

- [ ] **Step 4: Run tests and the migration checks**

Run: `pnpm --filter gateway exec vitest run tests/core/db/ingress-requests.test.ts tests/migrations.test.ts tests/jobs/backup-run.test.ts tests/jobs/backup-dump.test.ts && node scripts/check-migrations.mjs --base origin/main`
Expected: PASS. The migration is additive only. Backup tests still pass with the new table.

- [ ] **Step 5: Commit** schema, generated migration, module, and test (`feat(gateway): ingress_requests table`).

---

### Task 3: `Deps.defer` background-work seam

**Files:**
- Modify: `apps/gateway/src/deps.ts`, `apps/gateway/src/app.ts:24-26,46-53`, `apps/gateway/src/index.ts`
- Modify: `apps/gateway/tests/helpers/deps.ts` (`testDeps`)
- Test: `apps/gateway/tests/deps.test.ts`, `apps/gateway/tests/app.test.ts`, `apps/gateway/tests/index.test.ts`

**Interfaces:**
- `type Deferrer = { waitUntil(promise: Promise<unknown>): void }`
- `Deps.defer: (work: Promise<unknown>) => void`
- `createDeps(env: AppEnv, ctx?: Deferrer): Deps`: with `ctx`, `defer` calls `ctx.waitUntil(work)`; without it, `defer` attaches a no-op `.catch` so nothing is left unhandled
- `AppOptions.createDeps?: (env: AppEnv, ctx?: Deferrer) => Deps`; the middleware passes the request's execution context when Hono has one (`c.executionCtx` throws when absent, e.g. `app.request()` in tests; catch that and pass `undefined`)
- `index.ts`: `queue(batch, env, ctx)` and `scheduled(controller, env, ctx)` pass `ctx` to `createDeps`. The two workflow callers are unchanged.
- Test helper: `testDeps()` gets `defer` that pushes onto `deferred: Promise<unknown>[]`, and exports `flushDeferred(deps: Deps): Promise<void>`, which awaits `Promise.allSettled` on everything collected so far, in a loop until nothing new arrives (the helper keeps the array in a `WeakMap<Deps, Promise<unknown>[]>`)

- [ ] **Step 1: Write failing tests**
  - `deps.test.ts` `"defer hands work to the execution context"`: a fake ctx records the promise.
  - `deps.test.ts` `"defer without a context swallows rejections"`: `defer(Promise.reject(new Error("x")))` raises no unhandled rejection (assert via `process.on("unhandledRejection")` spy, or by awaiting a tick).
  - `app.test.ts` `"passes the execution context to createDeps when present"`: call `app.fetch(req, env, fakeCtx)` and assert the injected `createDeps` received `fakeCtx`. Also `"passes undefined when there is no execution context"`.
  - `index.test.ts`: queue and scheduled handlers forward `ctx` (assert via a `waitUntil` spy if `index.test.ts` already stubs `createDeps`; otherwise assert that `defer` reaches the ctx).

- [ ] **Step 2: Run and see them fail**: `pnpm --filter gateway exec vitest run tests/deps.test.ts tests/app.test.ts tests/index.test.ts`

- [ ] **Step 3: Implement as listed in Interfaces**

- [ ] **Step 4: Run the full gateway suite** (the signature change touches every `createApp` user): `pnpm --filter gateway exec vitest run && pnpm typecheck`. Expected: PASS.

- [ ] **Step 5: Commit** (`feat(gateway): defer seam for background work`).

---

### Task 4: Request log recorder (caps, throttle, aggregation)

**Files:**
- Create: `apps/gateway/src/ingress/request-log.ts`
- Test: `apps/gateway/tests/ingress/request-log.test.ts`

**Interfaces:**
- Consumes: `insertIngressRequest`, `addIngressRequestCount` (Task 2); `Deps.defer` (Task 3); `newId("req")`.
- Produces:
  - constants `HEADER_CAP_BYTES = 8192`, `FULL_ROW_LIMIT = 20`, `WINDOW_MS = 60_000`, `FLUSH_INTERVAL_MS = 10_000`
  - `capHeaders(headers: Record<string,string>, maxBytes = HEADER_CAP_BYTES): { headers: Record<string,string>; truncated: boolean }`: drop entries in descending value length until `JSON.stringify` byte length (UTF-8) ≤ `maxBytes`
  - `type RequestLogBase = { projectId: string; sourceId: string; receivedAt: number; headers: Record<string,string>; contentType: string | null }`
  - `type RequestLogEntry = { outcome: IngressOutcome; httpStatus: number; reason?: string; eventId?: string; providerEventId?: string | null; sizeBytes?: number; payloadSha256?: string }`
  - `createRequestLog(deps: Deps, logger: Logger, base: RequestLogBase): { record(entry: RequestLogEntry): void }`
    - `rate_limited` → always aggregated
    - `unauthorized` / `invalid_request` / `payload_too_large` → full row while the source's window count < `FULL_ROW_LIMIT`, otherwise aggregated
    - everything else → full row
    - every DB call goes through `deps.defer(promise.catch(err => logger.error("ingress.request_log_failed", { source_id, outcome, error: String(err) })))`
  - aggregated path: module-level `Map<string, AggState>` keyed `${sourceId}:${outcome}`, with `{ rowId, windowStart, pending, lastFlush }`. On a new window: flush the old `pending` (if > 0), then insert a new row (`count 1`, `aggregated true`, `headers_json null`, `received_at = windowStart`). In the same window: `pending++`, and when `now - lastFlush ≥ FLUSH_INTERVAL_MS`, call `addIngressRequestCount(rowId, pending)` and reset.
  - `resetRequestLogState(): void` for tests (clears both maps)

- [ ] **Step 1: Write failing tests** (fake `now`, `testDeps`, `flushDeferred`):
  - `"capHeaders keeps small headers untouched"`
  - `"capHeaders drops the largest values first and stays under 8 KB"`: 50 headers × 1,000 chars → result ≤ 8,192 bytes, `truncated: true`, the smallest headers kept
  - `"writes a full row for accepted with event id and sha"`
  - `"allows 20 full unauthorized rows per source per window, then aggregates"`: 25 × `unauthorized` → 20 full rows + 1 aggregated row; after advancing `now` by 10 s and recording once more, the aggregated `count` is 6
  - `"the 20-row budget is shared by unauthorized, invalid_request, and payload_too_large"`
  - `"a new window resets the budget and flushes the old remainder"`
  - `"rate_limited is always aggregated with null headers"`
  - `"budgets are per source"`
  - `"insert failure is logged and does not throw"`: `db.insert` rejects → `record()` returns normally, and after `flushDeferred` the logger got `ingress.request_log_failed`

- [ ] **Step 2: Run and see them fail**: `pnpm --filter gateway exec vitest run tests/ingress/request-log.test.ts`
- [ ] **Step 3: Implement `request-log.ts`**
- [ ] **Step 4: Run tests**: same command. Expected: PASS, 100% coverage on the file (`--coverage` with `--coverage.include=src/ingress/request-log.ts`).
- [ ] **Step 5: Commit** (`feat(gateway): ingress request log recorder`).

---

### Task 5: Wire the recorder into ingress

**Files:**
- Modify: `apps/gateway/src/ingress/route.ts`
- Test: `apps/gateway/tests/ingress/route.test.ts`

**Interfaces:**
- Consumes: `createRequestLog` (Task 4); `storableHeaders`, `authHeaderName`.
- After the `404` checks: compute `headers = storableHeaders(c.req.raw.headers, authHeaderName(source.authType, source.authConfig))` once (the current later computation reuses it), then `const log = createRequestLog(deps, logger, { projectId: source.projectId, sourceId, receivedAt: deps.now(), headers, contentType })`. Every later `return` records first, per the spec's outcome table:
  - limiter throws → `unavailable` / 503 / `limiter_failed`
  - limiter rejects → `rate_limited` / 429
  - body read fails → `invalid_request` / 400 / `body_read_failed`
  - body too large → `payload_too_large` / 413 / `too_large`
  - verify fails → `unauthorized` / 401 / `verdict.reason`
  - duplicate (both call sites) → `duplicate` / 200 / `eventId: existing`, `providerEventId`, `sizeBytes`
  - duplicate lookup throws → `unavailable` / 503 / `lookup_failed`
  - R2 put fails → `unavailable` / 503 / `r2_put_failed`, with `sizeBytes`, `payloadSha256`
  - store fails → `unavailable` / 503 / `store_failed`
  - accepted (paused or enqueued) → `accepted` / 202 / `eventId`, `providerEventId`, `sizeBytes`, `payloadSha256`
  - enqueue fails → `unavailable` / 503 / `enqueue_failed`, `eventId`
- `reject()` takes the outcome so each rejection records in one place. Existing logger lines are unchanged.

- [ ] **Step 1: Write failing tests** in `route.test.ts`, each asserting one row via `flushDeferred` + a select on `ingressRequests`: one test per bullet above, plus:
  - `"does not log unknown, disabled, or malformed sources"` (0 rows)
  - `"stores redacted headers and never the body"`: `authorization` → `[REDACTED]`, and the body text is absent from the row JSON
  - `"ingress response is unchanged when the log insert fails"`: wrap `deps.db` so `insert(ingressRequests)` rejects; a valid request still gets 202 `{ event_id }` and a bad signature still gets 401 `{ error: "unauthorized" }`

- [ ] **Step 2: Run and see them fail**: `pnpm --filter gateway exec vitest run tests/ingress/route.test.ts`
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run the ingress, e2e, and faults suites**: `pnpm --filter gateway exec vitest run tests/ingress tests/e2e.test.ts tests/faults.test.ts`. Expected: PASS. Existing tests may need `resetRequestLogState()` in `beforeEach`.
- [ ] **Step 5: Commit** (`feat(gateway): log every ingress outcome for known sources`).

---

### Task 6: Retention purge on the minute cron

**Files:**
- Modify: `apps/gateway/src/jobs/scheduled.ts` (inside the `RECONCILE_CRON` branch, after `purgeExpiredSessions`)
- Test: `apps/gateway/tests/jobs/scheduled.test.ts`

**Interfaces:**
- Consumes: `purgeExpiredIngressRequests` (Task 2); `readSetting(deps.db, STORAGE_SETTING)`.
- Behavior: `cutoff = deps.now() - ingress_log_retention_days * 86_400_000`; log `ingress_log.purged { count }`; on error log `ingress_log.purge_failed`, and the other jobs keep running.

- [ ] **Step 1: Write failing tests**
  - `"reconcile cron purges ingress requests older than the retention"`: storage setting 3 days; rows at now-4d and now-2d → only the now-2d row remains
  - `"uses 14 days when the stored storage setting predates the field"`: write the raw settings row without the key; rows at now-15d and now-13d → only now-13d remains
  - `"a purge failure is logged and other reconcile work still runs"`
- [ ] **Step 2: Run and see them fail**: `pnpm --filter gateway exec vitest run tests/jobs/scheduled.test.ts`
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run again**. Expected: PASS.
- [ ] **Step 5: Commit** (`feat(gateway): purge expired ingress requests`).

---

### Task 7: Admin API

**Files:**
- Create: `apps/gateway/src/admin/routes/requests.ts`
- Modify: `apps/gateway/src/admin/router.ts` (`routes.route("/requests", requestRoutes())` after `/events`)
- Modify: `apps/gateway/src/admin/routes/events.ts` (`GET /:id` adds `request_count`)
- Test: `apps/gateway/tests/admin/requests.test.ts`, `apps/gateway/tests/admin/events.test.ts`

**Interfaces:**
- Consumes: `searchIngressRequests`, `getIngressRequest`, `countEventRequests` (Task 2); `ingressRequestSearchQuery`, `projectScopeQuery`, `IngressRequestSummary`, `IngressRequest` (Task 1); `decodeCursor`/`encodeCursor`, `readQuery(c, schema, ["outcome"])`, `badCursor`, `requirePermission("events.read")`.
- `GET /requests` → `{ data: IngressRequestSummary[]; next_cursor: string | null }`
- `GET /requests/:id?project_id=` → `IngressRequest`, or `404 { error: "not_found" }`
- `GET /events/:id` → adds `request_count: number` (make it required in `WebhookEvent` now)

- [ ] **Step 1: Write failing tests**
  - `requests.test.ts`: `"lists newest first without headers"`, `"filters by repeated outcome"`, `"paginates with next_cursor"`, `"rejects a bad cursor"`, `"detail returns headers and truncation flag"`, `"detail is not found outside the project scope"`, `"detail keeps event_id after the event is purged"` (delete the event rows, then GET still shows `event_id`), `"viewer can read; unauthenticated gets 401"`
  - `events.test.ts`: `"event detail includes request_count of accepted and duplicate requests"`
  - `router.test.ts` already asserts that every route declares a permission; it must stay green.
- [ ] **Step 2: Run and see them fail**: `pnpm --filter gateway exec vitest run tests/admin/requests.test.ts tests/admin/events.test.ts tests/admin/router.test.ts`
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run again, then `pnpm typecheck`**. Expected: PASS.
- [ ] **Step 5: Commit** (`feat(admin): ingress requests API`).

---

### Task 8: Dashboard `/requests` page

**Files:**
- Create: `apps/dashboard/src/lib/queries/requests.ts`; modify `apps/dashboard/src/lib/queries/keys.ts` (`requests: { all, list(q), one(id, projectId) }`)
- Create: `apps/dashboard/src/routes/requests/index.tsx` (mirror `routes/events/index.tsx`, `pageTitle: "Requests"`)
- Create: `apps/dashboard/src/pages/RequestsPage.tsx`, `apps/dashboard/src/components/RequestFilters.tsx`, `apps/dashboard/src/components/RequestDetailPanel.tsx`, `apps/dashboard/src/components/OutcomeBadge.tsx`
- Modify: `apps/dashboard/src/components/AppNavigation.tsx` (`NavPath` gets `"/requests"`; Monitor group item `{ to: "/requests", label: "Requests", Icon: Inbox }` right after Events), `apps/dashboard/src/components/AppShell.tsx` (`KNOWN_SEGMENTS.requests`)
- Test: `apps/dashboard/tests/pages/RequestsPage.test.tsx`, `apps/dashboard/tests/components/RequestDetailPanel.test.tsx`, `apps/dashboard/tests/components/OutcomeBadge.test.tsx`, plus the existing navigation/page-title tests

**Interfaces:**
- `useRequestsPage(f)`: `useInfiniteQuery` on `/requests`, `limit: 50` (as `useEventsPage`)
- `useRequest(id, projectId)`: `useQuery` on `/requests/:id`
- `requestsSearch` zod (like `eventsSearch`): `source_id?`, `outcome?: IngressOutcome[]`, `event_id?`, `from?`, `to?`
- Columns, in order: Received, Source, Outcome, HTTP, Reason, Event (`IdText` link to `/events/$eventId`, or "—"), Provider ID, Size, Count (`aggregated` → `≥ {count}`, else empty)
- Row click opens `RequestDetailPanel` (side sheet): redacted headers (with a "Some headers were dropped (8 KB limit)" note when truncated), sha256, and an event link. If the event query returns 404, show **"Event no longer in hot storage"**.
- Empty state copy: **"No requests match these filters. Requests to unknown or disabled sources are not recorded."**

- [ ] **Step 1: Write failing tests**: list rendering with an aggregated row (`≥ 37`), outcome filter round-trip in search params, project switch clears `source_id`, empty-state copy, detail panel headers and truncation note, detail panel "Event no longer in hot storage" on a 404 event, the nav item is visible to viewers, page title "Requests".
- [ ] **Step 2: Run and see them fail**: `pnpm --filter dashboard exec vitest run tests/pages/RequestsPage.test.tsx tests/components/RequestDetailPanel.test.tsx tests/components/OutcomeBadge.test.tsx`
- [ ] **Step 3: Implement.** Run `pnpm build` once so the router plugin regenerates `routeTree.gen.ts`, and commit that generated file.
- [ ] **Step 4: Run the dashboard suite with coverage**: `pnpm --filter dashboard run test:coverage`. Expected: PASS at 100%.
- [ ] **Step 5: Commit** (`feat(dashboard): requests page`).

---

### Task 9: Event detail count and Storage setting field

**Files:**
- Modify: `apps/dashboard/src/pages/EventDetailPage.tsx` (under the `<h1>` at ~L89)
- Modify: `apps/dashboard/src/pages/settings/StorageTab.tsx` (number fields list ~L31-34)
- Test: `apps/dashboard/tests/pages/EventDetailPage.test.tsx`, `apps/dashboard/tests/pages/settings/*Storage*.test.tsx` (or `SettingsPage.test.tsx`, wherever the storage fields are tested)

**Interfaces:**
- Event detail: when `request_count > 1`, show **"Received {n} times in the last {d} days"** as a link to `/requests?event_id={id}`. `d` comes from the settings query's `storage.ingress_log_retention_days`, but viewers can't read settings, so if that query is not available the copy is **"Received {n} times recently"**. Count ≤ 1 shows nothing.
- Storage tab: add `["ingress_log_retention_days", "Request log retention (days)"]` with min 1 and max 90.

- [ ] **Step 1: Write failing tests**: count 3 shows the link with the correct href; count 1 shows nothing; viewer variant shows "recently"; the storage form saves 7 and rejects 91.
- [ ] **Step 2: Run and see them fail**: `pnpm --filter dashboard exec vitest run tests/pages/EventDetailPage.test.tsx tests/pages/SettingsPage.test.tsx`
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run** `pnpm --filter dashboard run test:coverage`. Expected: PASS.
- [ ] **Step 5: Commit** (`feat(dashboard): request count on event detail, log retention setting`).

---

### Task 10: Documentation and public page

**Files:**
- Create: `docs/requests.md` (structure like `docs/events.md`: business rules, design and interaction, boundaries, source and verification links; include the outcome table, the 20-row/8 KB/aggregation bounds, the retention, the extra D1 write per accepted request, and "no 404 rows")
- Modify: `docs/README.md` (row "requests.md | Ingress request log"), `docs/sources.md` (ingress outcomes are logged, link), `docs/events.md` (request count), `docs/settings.md` and `docs/archives.md` (new retention, not archived), `docs/architecture.md` (data model table list)
- Modify (sibling repo, follows `../com/AGENTS.md`, uses bun): `../com/app/routes/opensource-hookflare.tsx` (VI + EN feature line), `../com/tests/hookflare-page.test.ts`, `../com/docs/open-source.md`

- [ ] **Step 1:** Write `docs/requests.md` and the cross-page edits; keep each rule in its owning page and link instead of repeating it.
- [ ] **Step 2:** Update the `../com` page and its test; run that repo's test command (`bun test tests/hookflare-page.test.ts` per its AGENTS.md). Expected: PASS.
- [ ] **Step 3: Full verification in this repo**

Run: `pnpm typecheck && pnpm lint && pnpm test:coverage`
Expected: all green, 100% coverage.

- [ ] **Step 4: Manual check against a local instance**: `pnpm db:migrate:local && pnpm dev`. Send one valid request, the same request again (duplicate), and one with a bad signature. `/requests` should show 3 rows (accepted, duplicate, unauthorized/`mismatch`), and the event shows "Received 2 times…".
- [ ] **Step 5: Commit** the docs (`docs: ingress request log`). Commit `../com` separately in its own repo.
