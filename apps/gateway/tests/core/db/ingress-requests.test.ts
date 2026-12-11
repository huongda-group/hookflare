import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
	addIngressRequestCount,
	countEventRequests,
	getIngressRequest,
	insertIngressRequest,
	type NewIngressRequest,
	purgeExpiredIngressRequests,
	searchIngressRequests,
} from "../../../src/core/db/ingress-requests";
import { ingressRequests } from "../../../src/core/db/schema";
import { newId } from "../../../src/core/ids";
import { testDeps } from "../../helpers/deps";
import { seedPipeline } from "../../helpers/seed";

const T0 = 1_700_000_000_000;

async function setup() {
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
	return { deps, p, row };
}

describe("ingress requests", () => {
	it("inserts and reads back a full row including headers", async () => {
		const { deps, row } = await setup();
		const input = row({
			reason: "ok",
			eventId: "evt_1",
			providerEventId: "prov_1",
			headersJson: { "content-type": "application/json" },
			contentType: "application/json",
			sizeBytes: 12,
			payloadSha256: "abc",
		});
		await insertIngressRequest(deps.db, input);
		expect(await getIngressRequest(deps.db, input.id)).toEqual({
			...input,
			headersTruncated: false,
			count: 1,
			aggregated: false,
		});
	});

	it("search filters by project, source, outcomes, event, and time range", async () => {
		const { deps, p, row } = await setup();
		const other = await seedPipeline(deps);
		await insertIngressRequest(deps.db, row({ receivedAt: T0 }));
		await insertIngressRequest(
			deps.db,
			row({
				receivedAt: T0 + 10,
				outcome: "unauthorized",
				httpStatus: 401,
				eventId: "evt_x",
			}),
		);
		await insertIngressRequest(
			deps.db,
			row({
				receivedAt: T0 + 20,
				projectId: other.project.id,
				sourceId: other.source.id,
			}),
		);
		const ids = async (
			f: Partial<Parameters<typeof searchIngressRequests>[1]>,
		) =>
			(await searchIngressRequests(deps.db, { limit: 50, ...f })).map(
				(r) => r.receivedAt,
			);
		expect(await ids({ projectId: p.project.id })).toEqual([T0 + 10, T0]);
		expect(await ids({ sourceId: other.source.id })).toEqual([T0 + 20]);
		expect(
			await ids({ projectId: p.project.id, outcomes: ["unauthorized"] }),
		).toEqual([T0 + 10]);
		expect(await ids({ projectId: p.project.id, outcomes: [] })).toEqual([
			T0 + 10,
			T0,
		]);
		expect(await ids({ eventId: "evt_x", projectId: p.project.id })).toEqual([
			T0 + 10,
		]);
		expect(
			await ids({ projectId: p.project.id, from: T0 + 5, to: T0 + 15 }),
		).toEqual([T0 + 10]);
		const [first] = await searchIngressRequests(deps.db, { limit: 1 });
		expect(first).not.toHaveProperty("headersJson");
	});

	it("search paginates newest first with the after cursor", async () => {
		const { deps, p, row } = await setup();
		const a = row({ id: "req_pa_a", receivedAt: T0 });
		const b = row({ id: "req_pa_b", receivedAt: T0 });
		const c = row({ id: "req_pa_c", receivedAt: T0 + 1 });
		for (const r of [a, b, c]) {
			await insertIngressRequest(deps.db, r);
		}
		const page = await searchIngressRequests(deps.db, {
			limit: 2,
			projectId: p.project.id,
		});
		expect(page.map((r) => r.id)).toEqual(["req_pa_c", "req_pa_b", "req_pa_a"]);
		const next = await searchIngressRequests(deps.db, {
			limit: 2,
			projectId: p.project.id,
			after: { at: T0, id: "req_pa_b" },
		});
		expect(next.map((r) => r.id)).toEqual(["req_pa_a"]);
	});

	it("getIngressRequest scopes by project", async () => {
		const { deps, p, row } = await setup();
		const other = await seedPipeline(deps);
		const input = row();
		await insertIngressRequest(deps.db, input);
		expect((await getIngressRequest(deps.db, input.id, p.project.id))?.id).toBe(
			input.id,
		);
		expect(
			await getIngressRequest(deps.db, input.id, other.project.id),
		).toBeNull();
		expect(await getIngressRequest(deps.db, "req_missing")).toBeNull();
	});

	it("countEventRequests counts accepted and duplicate only", async () => {
		const { deps, row } = await setup();
		const eventId = "evt_shared";
		const outcomes = [
			"accepted",
			"duplicate",
			"duplicate",
			"unavailable",
		] as const;
		for (const [i, outcome] of outcomes.entries()) {
			await insertIngressRequest(
				deps.db,
				row({ id: `req_${i}`, outcome, eventId }),
			);
		}
		expect(await countEventRequests(deps.db, eventId)).toBe(3);
		expect(await countEventRequests(deps.db, "evt_none")).toBe(0);
	});

	it("addIngressRequestCount increments count", async () => {
		const { deps, row } = await setup();
		const input = row({ outcome: "rate_limited", httpStatus: 429 });
		await insertIngressRequest(deps.db, input);
		await addIngressRequestCount(deps.db, input.id, 4);
		expect((await getIngressRequest(deps.db, input.id))?.count).toBe(5);
	});

	it("purge deletes only rows older than the cutoff, in bounded chunks", async () => {
		const { deps, p, row } = await setup();
		for (let i = 0; i < 25; i++) {
			await insertIngressRequest(
				deps.db,
				row({ id: `req_old_${i}`, receivedAt: 100 }),
			);
		}
		for (let i = 0; i < 2; i++) {
			await insertIngressRequest(
				deps.db,
				row({ id: `req_new_${i}`, receivedAt: 10_000 }),
			);
		}
		const cutoff = 5_000;
		expect(await purgeExpiredIngressRequests(deps.db, cutoff, 10, 2)).toBe(20);
		expect(await purgeExpiredIngressRequests(deps.db, cutoff, 10, 2)).toBe(5);
		expect(await purgeExpiredIngressRequests(deps.db, 1)).toBe(0);
		const left = await deps.db
			.select()
			.from(ingressRequests)
			.where(eq(ingressRequests.projectId, p.project.id))
			.all();
		expect(left.map((r) => r.id).sort()).toEqual(["req_new_0", "req_new_1"]);
	});
});
