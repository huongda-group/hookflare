import type { EventSummary, WebhookEvent } from "@hookflare/shared";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { insertIngressRequest } from "../../src/core/db/ingress-requests";
import { deliveries } from "../../src/core/db/schema";
import { newId } from "../../src/core/ids";
import { createLogger } from "../../src/core/log";
import { clearSsrfCache } from "../../src/core/ssrf";
import { processDelivery } from "../../src/delivery/consumer";
import { adminApp } from "../helpers/admin";
import { testDeps } from "../helpers/deps";
import { seedDelivery, seedPipeline } from "../helpers/seed";

beforeEach(() => {
	clearSsrfCache();
	for (const m of ["log", "warn", "error"] as const)
		vi.spyOn(console, m).mockImplementation(() => {});
});

describe("admin events", () => {
	it("returns the event with deliveries and attempts, without the body", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const { eventId, deliveryId } = await seedDelivery(deps, p, {
			headers: {
				"content-type": "application/json",
				authorization: "[REDACTED]",
			},
		});
		await processDelivery(deps, deliveryId, createLogger(deps.env, {}));

		const api = await adminApp(deps);
		const res = await api.request("GET", `/events/${eventId}`);
		expect(res.status).toBe(200);
		const event = await res.json<
			Record<string, unknown> & {
				deliveries: { status: string; attempts: { http_status: number }[] }[];
			}
		>();
		expect(event).toMatchObject({
			id: eventId,
			source_id: p.source.id,
			headers: { authorization: "[REDACTED]" },
		});
		expect(event.deliveries).toHaveLength(1);
		expect(event.deliveries[0]).toMatchObject({
			id: deliveryId,
			status: "delivered",
			attempt_count: 1,
		});
		expect(event.deliveries[0].attempts).toEqual([
			expect.objectContaining({ attempt_no: 1, http_status: 200 }),
		]);
		expect(JSON.stringify(event)).not.toContain("hello");
		expect(Object.keys(event)).not.toContain("body_inline");
	});

	it("event detail includes request_count of accepted and duplicate requests", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const { eventId } = await seedDelivery(deps, p);
		const other = await seedDelivery(deps, p);
		const base = {
			projectId: p.project.id,
			sourceId: p.source.id,
			receivedAt: 1,
			httpStatus: 202,
		};
		const rows = [
			{ outcome: "accepted", eventId },
			{ outcome: "duplicate", eventId },
			{ outcome: "unauthorized", eventId },
			{ outcome: "accepted", eventId: other.eventId },
		] as const;
		for (const r of rows) {
			await insertIngressRequest(deps.db, {
				...base,
				id: newId("req", 1),
				...r,
			});
		}
		const api = await adminApp(deps);
		const event = await (
			await api.request("GET", `/events/${eventId}`)
		).json<WebhookEvent>();
		expect(event.request_count).toBe(2);
		const none = await (
			await api.request("GET", `/events/${other.eventId}`)
		).json<WebhookEvent>();
		expect(none.request_count).toBe(1);
	});

	it("returns 404 for an unknown event", async () => {
		const api = await adminApp(testDeps());
		expect(
			(await api.request("GET", "/events/evt_01JZZZZZZZZZZZZZZZZZZZZZZZ"))
				.status,
		).toBe(404);
	});

	it("exposes next_attempt_at on deliveries", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const { eventId } = await seedDelivery(deps, p, {
			status: "retrying",
			delivery: { status: "retrying", nextAttemptAt: 123 },
		});
		const api = await adminApp(deps);
		const res = await api.request("GET", `/events/${eventId}`);
		expect(res.status).toBe(200);
		const event = await res.json<{
			deliveries: { next_attempt_at: number | null }[];
		}>();
		expect(event.deliveries).toHaveLength(1);
		expect(event.deliveries[0].next_attempt_at).toBe(123);
	});
});

describe("GET /events", () => {
	async function fixture() {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const base = 1_800_000_000_000 + Math.floor(Math.random() * 1e9);
		const mk = (
			offset: number,
			status: "delivered" | "dead",
			provider?: string,
		) =>
			seedDelivery(deps, p, {
				status,
				event: { receivedAt: base + offset, providerEventId: provider ?? null },
			});
		const a = await mk(0, "delivered", "evt-a");
		const b = await mk(1000, "dead");
		const c = await mk(2000, "delivered");
		const api = await adminApp(deps, { role: "viewer" });
		return { deps, p, base, a, b, c, api };
	}

	it("lists newest first with the latest delivery and pages with a cursor", async () => {
		const { p, a, b, c, api } = await fixture();
		const first = await (
			await api.request("GET", `/events?source_id=${p.source.id}&limit=2`)
		).json<{ data: EventSummary[]; next_cursor: string | null }>();
		expect(first.data.map((e) => e.id)).toEqual([c.eventId, b.eventId]);
		expect(first.data[1].latest_delivery).toMatchObject({
			id: b.deliveryId,
			status: "dead",
		});
		expect(first.next_cursor).not.toBeNull();
		const second = await (
			await api.request(
				"GET",
				`/events?source_id=${p.source.id}&limit=2&cursor=${first.next_cursor}`,
			)
		).json<{ data: EventSummary[]; next_cursor: string | null }>();
		expect(second.data.map((e) => e.id)).toEqual([a.eventId]);
		expect(second.next_cursor).toBeNull();
	});

	it("filters by repeated status, destination, time range, and provider id", async () => {
		const { p, base, a, b, c, api } = await fixture();
		const q = async (qs: string) =>
			(
				await (
					await api.request("GET", `/events?source_id=${p.source.id}&${qs}`)
				).json<{ data: EventSummary[] }>()
			).data.map((e) => e.id);
		expect(await q("status=dead")).toEqual([b.eventId]);
		expect(await q("status=dead&status=delivered")).toEqual([
			c.eventId,
			b.eventId,
			a.eventId,
		]);
		expect(await q(`destination_id=${p.destination.id}&status=dead`)).toEqual([
			b.eventId,
		]);
		expect(await q(`from=${base + 500}&to=${base + 1500}`)).toEqual([
			b.eventId,
		]);
		expect(await q("provider_event_id=evt-a")).toEqual([a.eventId]);
	});

	it("requires source_id with provider_event_id and rejects a bad cursor", async () => {
		const { api } = await fixture();
		expect(
			(await api.request("GET", "/events?provider_event_id=x")).status,
		).toBe(400);
		expect((await api.request("GET", "/events?cursor=garbage")).status).toBe(
			400,
		);
		expect((await api.request("GET", "/events?status=nope")).status).toBe(400);
	});

	it("reports latest_delivery null for an event without deliveries", async () => {
		const { deps, p, c, api } = await fixture();
		await deps.db.delete(deliveries).where(eq(deliveries.id, c.deliveryId));
		const page = await (
			await api.request("GET", `/events?source_id=${p.source.id}&limit=1`)
		).json<{ data: EventSummary[] }>();
		expect(page.data).toEqual([
			expect.objectContaining({ id: c.eventId, latest_delivery: null }),
		]);
	});

	it("rejects an invalid project scope on event detail, deliveries, and payload", async () => {
		const { deps, a } = await fixture();
		const api = await adminApp(deps, { role: "operator" });
		for (const suffix of ["", "/deliveries", "/payload"]) {
			const res = await api.request(
				"GET",
				`/events/${a.eventId}${suffix}?project_id=not-a-project`,
			);
			expect.soft(res.status, suffix).toBe(400);
			expect.soft(await res.json()).toMatchObject({
				error: "invalid_request",
				issues: [expect.objectContaining({ path: "project_id" })],
			});
		}
	});

	it("never returns headers or body in the list", async () => {
		const { p, api } = await fixture();
		const text = await (
			await api.request("GET", `/events?source_id=${p.source.id}`)
		).text();
		expect(text).not.toContain("hello");
		expect(text).not.toContain("headers");
	});
});

describe("GET /events/:id/deliveries", () => {
	it("lists every delivery of the event oldest first, with attempts", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const { eventId, deliveryId } = await seedDelivery(deps, p);
		await processDelivery(deps, deliveryId, createLogger(deps.env, {}));
		const api = await adminApp(deps, { role: "viewer" });
		const res = await api.request("GET", `/events/${eventId}/deliveries`);
		expect(res.status).toBe(200);
		const body = await res.json<{
			data: { id: string; attempts: { http_status: number }[] }[];
		}>();
		expect(body.data.map((d) => d.id)).toEqual([deliveryId]);
		expect(body.data[0].attempts).toEqual([
			expect.objectContaining({ attempt_no: 1, http_status: 200 }),
		]);
		expect(
			(await api.request("GET", "/events/evt_missing/deliveries")).status,
		).toBe(404);
	});
});

describe("M4 additions", () => {
	it("filters by http_status, alone and combined with status", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const gone = await seedDelivery(deps, p, {
			status: "failed_final",
			delivery: { lastHttpStatus: 410 },
		});
		const retry = await seedDelivery(deps, p, {
			status: "retrying",
			delivery: { lastHttpStatus: 410, nextAttemptAt: deps.now() + 60_000 },
		});
		await seedDelivery(deps, p, {
			status: "delivered",
			delivery: { lastHttpStatus: 200 },
		});
		const api = await adminApp(deps, { role: "viewer" });
		const ids = async (q: string) =>
			(
				await (
					await api.request("GET", `/events?source_id=${p.source.id}${q}`)
				).json<{ data: EventSummary[] }>()
			).data.map((e) => e.id);
		expect((await ids("&http_status=410")).sort()).toEqual(
			[gone.eventId, retry.eventId].sort(),
		);
		expect(await ids("&http_status=410&status=retrying")).toEqual([
			retry.eventId,
		]);
	});

	it("returns destination, HTTP status, and next retry in latest_delivery", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const next = deps.now() + 60_000;
		const d = await seedDelivery(deps, p, {
			status: "retrying",
			delivery: { lastHttpStatus: 503, nextAttemptAt: next, attemptCount: 2 },
		});
		const api = await adminApp(deps, { role: "viewer" });
		const page = await (
			await api.request("GET", `/events?source_id=${p.source.id}`)
		).json<{ data: EventSummary[] }>();
		expect(page.data[0]?.latest_delivery).toEqual({
			id: d.deliveryId,
			destination_id: p.destination.id,
			kind: "initial",
			status: "retrying",
			attempt_count: 2,
			last_http_status: 503,
			next_attempt_at: next,
		});
	});

	it("returns created_by on event deliveries", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const d = await seedDelivery(deps, p, { status: "dead" });
		await deps.db.insert(deliveries).values({
			id: newId("dlv", deps.now() + 5),
			eventId: d.eventId,
			destinationId: p.destination.id,
			projectId: p.project.id,
			kind: "replay",
			status: "queued",
			createdBy: "ops@example.com",
			createdAt: deps.now() + 5,
		});
		const api = await adminApp(deps, { role: "viewer" });
		const event = await (
			await api.request("GET", `/events/${d.eventId}`)
		).json<WebhookEvent>();
		expect(event.deliveries.map((x) => x.created_by)).toEqual([
			null,
			"ops@example.com",
		]);
	});
});
