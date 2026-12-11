import type { IngressRequest, IngressRequestSummary } from "@hookflare/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app";
import {
	insertIngressRequest,
	type NewIngressRequest,
} from "../../src/core/db/ingress-requests";
import { deliveries, webhookEvents } from "../../src/core/db/schema";
import { newId } from "../../src/core/ids";
import { adminApp } from "../helpers/admin";
import { testDeps } from "../helpers/deps";
import { seedDelivery, seedPipeline } from "../helpers/seed";

const T0 = 1_700_000_000_000;

type Page = { data: IngressRequestSummary[]; next_cursor: string | null };

async function fixture() {
	const deps = testDeps();
	const p = await seedPipeline(deps);
	const row = (over: Partial<NewIngressRequest> = {}): NewIngressRequest => ({
		id: newId("req", over.receivedAt ?? T0),
		projectId: p.project.id,
		sourceId: p.source.id,
		receivedAt: T0,
		outcome: "accepted",
		httpStatus: 202,
		...over,
	});
	const api = await adminApp(deps, { role: "viewer" });
	return { deps, p, row, api };
}

describe("admin requests", () => {
	it("lists newest first without headers", async () => {
		const { deps, p, row, api } = await fixture();
		const older = row({
			receivedAt: T0,
			headersJson: { "x-secret": "1" },
			payloadSha256: "abc",
		});
		const newer = row({ receivedAt: T0 + 1000, outcome: "unauthorized" });
		await insertIngressRequest(deps.db, older);
		await insertIngressRequest(deps.db, newer);
		const res = await api.request("GET", `/requests?source_id=${p.source.id}`);
		expect(res.status).toBe(200);
		const page = await res.json<Page>();
		expect(page.data.map((r) => r.id)).toEqual([newer.id, older.id]);
		expect(page.next_cursor).toBeNull();
		expect(page.data[1]).toEqual({
			id: older.id,
			project_id: older.projectId,
			source_id: older.sourceId,
			received_at: T0,
			outcome: "accepted",
			http_status: 202,
			reason: null,
			event_id: null,
			provider_event_id: null,
			content_type: null,
			size_bytes: null,
			count: 1,
			aggregated: false,
		});
		expect(JSON.stringify(page)).not.toContain("x-secret");
	});

	it("filters by repeated outcome", async () => {
		const { deps, p, row, api } = await fixture();
		const a = row({ receivedAt: T0, outcome: "accepted" });
		const b = row({ receivedAt: T0 + 1, outcome: "duplicate" });
		const c = row({ receivedAt: T0 + 2, outcome: "unauthorized" });
		for (const r of [a, b, c]) await insertIngressRequest(deps.db, r);
		const page = await (
			await api.request(
				"GET",
				`/requests?source_id=${p.source.id}&outcome=accepted&outcome=unauthorized`,
			)
		).json<Page>();
		expect(page.data.map((r) => r.id)).toEqual([c.id, a.id]);
	});

	it("project_id scopes the list to that project", async () => {
		const { deps, p, row, api } = await fixture();
		const other = await seedPipeline(deps);
		const mine = row({ receivedAt: T0 });
		const theirs = row({
			receivedAt: T0 + 1,
			projectId: other.project.id,
			sourceId: other.source.id,
		});
		await insertIngressRequest(deps.db, mine);
		await insertIngressRequest(deps.db, theirs);
		const listed = async (projectId: string) =>
			(
				await (
					await api.request("GET", `/requests?project_id=${projectId}`)
				).json<Page>()
			).data.map((r) => r.id);
		expect(await listed(other.project.id)).toEqual([theirs.id]);
		expect(await listed(p.project.id)).toEqual([mine.id]);
	});

	it("paginates with next_cursor", async () => {
		const { deps, p, row, api } = await fixture();
		const rows = [0, 1, 2].map((i) => row({ receivedAt: T0 + i }));
		for (const r of rows) await insertIngressRequest(deps.db, r);
		const first = await (
			await api.request("GET", `/requests?source_id=${p.source.id}&limit=2`)
		).json<Page>();
		expect(first.data.map((r) => r.id)).toEqual([rows[2].id, rows[1].id]);
		expect(first.next_cursor).not.toBeNull();
		const second = await (
			await api.request(
				"GET",
				`/requests?source_id=${p.source.id}&limit=2&cursor=${first.next_cursor}`,
			)
		).json<Page>();
		expect(second.data.map((r) => r.id)).toEqual([rows[0].id]);
		expect(second.next_cursor).toBeNull();
	});

	it("rejects an invalid outcome", async () => {
		const { api } = await fixture();
		expect((await api.request("GET", "/requests?outcome=nope")).status).toBe(
			400,
		);
	});

	it("rejects a bad cursor", async () => {
		const { api } = await fixture();
		expect((await api.request("GET", "/requests?cursor=garbage")).status).toBe(
			400,
		);
	});

	it("detail returns headers and truncation flag", async () => {
		const { deps, row, api } = await fixture();
		const r = row({
			headersJson: { "content-type": "application/json" },
			headersTruncated: true,
			payloadSha256: "abc",
			aggregated: true,
			count: 5,
		});
		await insertIngressRequest(deps.db, r);
		const res = await api.request("GET", `/requests/${r.id}`);
		expect(res.status).toBe(200);
		expect(await res.json<IngressRequest>()).toMatchObject({
			id: r.id,
			headers: { "content-type": "application/json" },
			headers_truncated: true,
			payload_sha256: "abc",
			aggregated: true,
			count: 5,
		});
	});

	it("detail returns null headers when none were stored", async () => {
		const { deps, row, api } = await fixture();
		const r = row();
		await insertIngressRequest(deps.db, r);
		expect(
			await (
				await api.request("GET", `/requests/${r.id}`)
			).json<IngressRequest>(),
		).toMatchObject({ headers: null, headers_truncated: false });
	});

	it("detail is not found outside the project scope", async () => {
		const { deps, row, api } = await fixture();
		const r = row();
		await insertIngressRequest(deps.db, r);
		expect(
			(await api.request("GET", `/requests/${r.id}?project_id=prj_other`))
				.status,
		).toBe(404);
		expect(
			(await api.request("GET", `/requests/${r.id}?project_id=${r.projectId}`))
				.status,
		).toBe(200);
		expect((await api.request("GET", "/requests/req_missing")).status).toBe(
			404,
		);
		expect(
			(await api.request("GET", `/requests/${r.id}?project_id=`)).status,
		).toBe(400);
	});

	it("detail keeps event_id after the event is purged", async () => {
		const { deps, p, row, api } = await fixture();
		const { eventId } = await seedDelivery(deps, p);
		const r = row({ eventId });
		await insertIngressRequest(deps.db, r);
		await deps.db.delete(deliveries).where(eq(deliveries.eventId, eventId));
		await deps.db.delete(webhookEvents).where(eq(webhookEvents.id, eventId));
		const res = await api.request("GET", `/requests/${r.id}`);
		expect(res.status).toBe(200);
		expect((await res.json<IngressRequest>()).event_id).toBe(eventId);
	});

	it("viewer can read; unauthenticated gets 401", async () => {
		const { deps, row, api } = await fixture();
		const r = row();
		await insertIngressRequest(deps.db, r);
		expect((await api.request("GET", "/requests")).status).toBe(200);
		const app = createApp({ createDeps: () => deps });
		const anon = await app.request(
			"https://hookflare.example.com/api/admin/v1/requests",
			{},
			deps.env,
		);
		expect(anon.status).toBe(401);
	});
});
