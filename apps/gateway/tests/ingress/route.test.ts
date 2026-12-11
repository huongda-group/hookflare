import { eq } from "drizzle-orm";
import {
	beforeEach,
	describe,
	expect,
	it,
	type MockInstance,
	vi,
} from "vitest";
import { createApp } from "../../src/app";
import { encryptSecret } from "../../src/core/crypto";
import {
	deliveries,
	ingressRequests,
	sources,
	webhookEvents,
} from "../../src/core/db/schema";
import { aad } from "../../src/core/secrets";
import { clearSourceCache } from "../../src/core/source-cache";
import type { Deps } from "../../src/deps";
import { resetRequestLogState } from "../../src/ingress/request-log";
import {
	flushDeferred,
	type RecordingQueue,
	recordingQueue,
	testDeps,
	withFailingBatch,
} from "../helpers/deps";
import { denyAllLimiter, testEnv } from "../helpers/env";
import { faultyDeps } from "../helpers/faults";
import {
	seedDelivery,
	seedPipeline,
	TEST_SOURCE_SECRET,
} from "../helpers/seed";

function post(
	deps: Deps,
	path: string,
	body?: BodyInit,
	headers: Record<string, string> = {},
) {
	return createApp({ createDeps: () => deps }).request(
		path,
		{ method: "POST", body, headers },
		deps.env,
	);
}

async function eventsOf(deps: Deps, sourceId: string) {
	return deps.db
		.select()
		.from(webhookEvents)
		.where(eq(webhookEvents.sourceId, sourceId));
}

async function hmacHex(
	data: Uint8Array,
	secret = TEST_SOURCE_SECRET,
): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, data))]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

let logSpy: MockInstance<typeof console.log>;

function loggedLines(): Record<string, unknown>[] {
	return logSpy.mock.calls.map((call) => JSON.parse(call[0] as string));
}

function rejection(): Record<string, unknown> | undefined {
	return loggedLines().find((l) => l.msg === "ingress.rejected");
}

const hmacSource = {
	authType: "hmac" as const,
	authConfig: { header: "x-sig", algorithm: "sha256", encoding: "hex" },
};

describe("POST /in/:sourceId", () => {
	beforeEach(() => {
		clearSourceCache();
		resetRequestLogState();
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	it("stores the event, creates a queued delivery, enqueues it, and returns 202", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps, { source: hmacSource });
		const body = new TextEncoder().encode('{"id":"evt_provider_1"}');
		const res = await post(deps, `/in/${p.source.id}`, body, {
			"content-type": "application/json",
			"x-sig": await hmacHex(body),
			authorization: "Bearer leak",
			"cf-connecting-ip": "1.2.3.4",
			"proxy-authorization": "p",
		});
		expect(res.status).toBe(202);
		const { event_id } = (await res.json()) as { event_id: string };
		expect(event_id).toMatch(/^evt_/);

		const [event] = await eventsOf(deps, p.source.id);
		expect(event.id).toBe(event_id);
		expect(new Uint8Array(event.bodyInline as Uint8Array)).toEqual(body);
		expect(event.sizeBytes).toBe(body.byteLength);
		expect(event.contentType).toBe("application/json");
		expect(event.headersJson["x-sig"]).toBe("[REDACTED]");
		expect(event.headersJson.authorization).toBe("[REDACTED]");
		expect(event.headersJson["cf-connecting-ip"]).toBeUndefined();
		expect(event.headersJson["proxy-authorization"]).toBeUndefined();
		const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
		expect(event.payloadSha256).toBe(
			[...digest].map((b) => b.toString(16).padStart(2, "0")).join(""),
		);

		const [delivery] = await deps.db
			.select()
			.from(deliveries)
			.where(eq(deliveries.eventId, event_id));
		expect(delivery).toMatchObject({
			status: "queued",
			kind: "initial",
			attemptCount: 0,
			destinationId: p.destination.id,
		});
		expect(delivery.enqueuedAt).toBeTypeOf("number");
		expect((deps.queue as RecordingQueue).sent).toEqual([
			{ deliveryId: delivery.id },
		]);
	});

	it("accepts an empty body", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps, { source: hmacSource });
		const res = await post(deps, `/in/${p.source.id}`, undefined, {
			"x-sig": await hmacHex(new Uint8Array()),
		});
		expect(res.status).toBe(202);
		const [event] = await eventsOf(deps, p.source.id);
		expect(event.sizeBytes).toBe(0);
	});

	it("extracts and stores the provider event id", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps, {
			source: { eventIdFrom: "json_path", eventIdSelector: "$.data.id" },
		});
		await post(deps, `/in/${p.source.id}`, '{"data":{"id":"pi_123"}}');
		const [event] = await eventsOf(deps, p.source.id);
		expect(event.providerEventId).toBe("pi_123");
	});

	it.each([
		["a malformed id", "/in/not-an-id"],
		["an unknown source", "/in/src_01JAAAAAAAAAAAAAAAAAAAAAAA"],
	])("returns 404 for %s", async (_label, path) => {
		const res = await post(testDeps(), path, "{}");
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "not_found" });
	});

	it("returns 404 for a disabled source or project", async () => {
		const deps = testDeps();
		const disabled = await seedPipeline(deps, {
			source: { status: "disabled" },
		});
		expect((await post(deps, `/in/${disabled.source.id}`, "{}")).status).toBe(
			404,
		);
		const p = await seedPipeline(deps);
		await deps.env.DB.prepare(
			"UPDATE projects SET status = 'disabled' WHERE id = ?",
		)
			.bind(p.project.id)
			.run();
		expect((await post(deps, `/in/${p.source.id}`, "{}")).status).toBe(404);
	});

	it("serves the cached bundle for 30 s", async () => {
		let now = 1_800_000_000_000;
		const deps = testDeps({ now: () => now });
		const p = await seedPipeline(deps);
		expect((await post(deps, `/in/${p.source.id}`, "{}")).status).toBe(202);
		await deps.env.DB.prepare(
			"UPDATE sources SET status = 'disabled' WHERE id = ?",
		)
			.bind(p.source.id)
			.run();
		now += 29_000;
		expect((await post(deps, `/in/${p.source.id}`, "{}")).status).toBe(202);
		now += 2_000;
		expect((await post(deps, `/in/${p.source.id}`, "{}")).status).toBe(404);
	});

	it("returns 503 and does not cache when the source lookup fails", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const broken: Deps = {
			...deps,
			db: new Proxy(deps.db, {
				get(target, prop, receiver) {
					if (prop === "select" || prop === "query")
						throw new Error("D1_ERROR: simulated outage");
					return Reflect.get(target, prop, receiver);
				},
			}),
		};
		const res = await post(broken, `/in/${p.source.id}`, "{}");
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: "unavailable" });
		expect((await post(deps, `/in/${p.source.id}`, "{}")).status).toBe(202);
	});

	it("returns 429 when the limiter rejects", async () => {
		const deps = testDeps({
			env: testEnv({ INGRESS_LIMITER: denyAllLimiter }),
		});
		const p = await seedPipeline(deps);
		const res = await post(deps, `/in/${p.source.id}`, "{}");
		expect(res.status).toBe(429);
		expect(await res.json()).toEqual({ error: "rate_limited" });
	});

	it("returns 503 and stores nothing when the limiter itself fails", async () => {
		const deps = testDeps({
			env: testEnv({
				INGRESS_LIMITER: {
					limit: async () => {
						throw new Error("limiter unavailable");
					},
				} as unknown as RateLimit,
			}),
		});
		const p = await seedPipeline(deps);
		const res = await post(deps, `/in/${p.source.id}`, "{}");
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: "unavailable" });
		expect(await eventsOf(deps, p.source.id)).toHaveLength(0);
	});

	it("returns 413 above max_body_bytes and stores nothing", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps, { source: { maxBodyBytes: 10 } });
		const res = await post(deps, `/in/${p.source.id}`, "x".repeat(11));
		expect(res.status).toBe(413);
		expect(await res.json()).toEqual({ error: "payload_too_large" });
		expect(rejection()).toMatchObject({ reason: "too_large" });
		expect(await eventsOf(deps, p.source.id)).toHaveLength(0);
	});

	it("returns 401 for a bad signature and stores nothing", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps, { source: hmacSource });
		const res = await post(deps, `/in/${p.source.id}`, "{}", {
			"x-sig": "00".repeat(32),
		});
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "unauthorized" });
		expect(rejection()).toMatchObject({
			reason: "unauthorized",
			verify_failure: "mismatch",
		});
		expect(await eventsOf(deps, p.source.id)).toHaveLength(0);
	});

	it("returns 400 when the client aborts mid-upload and stores nothing", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.error(new Error("client disconnected"));
			},
		});
		const res = await post(deps, `/in/${p.source.id}`, body);
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "invalid_request" });
		expect(rejection()).toMatchObject({ reason: "body_read_failed" });
		expect(await eventsOf(deps, p.source.id)).toHaveLength(0);
	});

	it("returns 503 when the D1 write fails and enqueues nothing", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const queue = recordingQueue();
		const res = await post(
			{ ...deps, db: withFailingBatch(deps.db), queue },
			`/in/${p.source.id}`,
			"{}",
		);
		expect(res.status).toBe(503);
		expect(queue.sent).toHaveLength(0);
		expect(await eventsOf(deps, p.source.id)).toHaveLength(0);
	});

	it("returns 503 when the queue fails and leaves the delivery pending", async () => {
		const deps = testDeps({ queue: recordingQueue({ fail: true }) });
		const p = await seedPipeline(deps);
		const res = await post(deps, `/in/${p.source.id}`, "{}");
		expect(res.status).toBe(503);
		const [event] = await eventsOf(deps, p.source.id);
		const [delivery] = await deps.db
			.select()
			.from(deliveries)
			.where(eq(deliveries.eventId, event.id));
		expect(delivery.status).toBe("pending");
		expect(delivery.enqueuedAt).toBeNull();
	});

	const withEventId = {
		eventIdFrom: "header" as const,
		eventIdSelector: "x-event-id",
	};
	const big = (n: number) => new Uint8Array(n).fill(0x61);

	async function deliveriesOf(deps: Deps, eventId: string) {
		return deps.db
			.select()
			.from(deliveries)
			.where(eq(deliveries.eventId, eventId));
	}

	it("stores a body above 64 KiB in R2 with an empty inline body", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const body = big(200_000);
		const res = await post(deps, `/in/${p.source.id}`, body, {
			"content-type": "application/octet-stream",
		});
		expect(res.status).toBe(202);
		const [event] = await eventsOf(deps, p.source.id);
		expect(event.r2Key).toMatch(/^events\/\d{4}\/\d{2}\/\d{2}\/evt_/);
		expect(event.bodyInline.byteLength).toBe(0);
		expect(event.sizeBytes).toBe(200_000);
		const obj = await deps.payloads.get(event.r2Key as string);
		expect(new Uint8Array(await (obj as R2ObjectBody).arrayBuffer())).toEqual(
			body,
		);
	});

	it("keeps exactly 64 KiB inline and moves 64 KiB + 1 to R2", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		await post(deps, `/in/${p.source.id}`, big(65_536));
		await post(deps, `/in/${p.source.id}`, big(65_537));
		const events = (await eventsOf(deps, p.source.id)).sort(
			(a, b) => a.sizeBytes - b.sizeBytes,
		);
		expect(
			events.map((e) => [
				e.sizeBytes,
				e.r2Key === null,
				e.bodyInline.byteLength,
			]),
		).toEqual([
			[65_536, true, 65_536],
			[65_537, false, 0],
		]);
	});

	it("caps at 1 MiB by default and at max_body_bytes when set", async () => {
		const deps = testDeps();
		const def = await seedPipeline(deps);
		expect(
			(await post(deps, `/in/${def.source.id}`, big(1_048_577))).status,
		).toBe(413);
		const large = await seedPipeline(deps, {
			source: { maxBodyBytes: 10_485_760 },
		});
		expect(
			(await post(deps, `/in/${large.source.id}`, big(2_000_000))).status,
		).toBe(202);
	});

	it("returns 503 and stores nothing when the R2 put fails", async () => {
		const deps = faultyDeps(testDeps(), { r2: [{ match: /^put / }] });
		const p = await seedPipeline(deps);
		expect((await post(deps, `/in/${p.source.id}`, big(100_000))).status).toBe(
			503,
		);
		expect(await eventsOf(deps, p.source.id)).toHaveLength(0);
		expect((deps.queue as RecordingQueue).sent).toHaveLength(0);
	});

	it("returns 503 and deletes the R2 object when the D1 write fails", async () => {
		const deps = faultyDeps(testDeps(), {
			d1: [{ match: /insert into "webhook_events"/ }],
		});
		const p = await seedPipeline(testDeps());
		const res = await post(deps, `/in/${p.source.id}`, big(100_000));
		expect(res.status).toBe(503);
		const put = deps.r2Log.find((l) => l.startsWith("put "));
		expect(deps.r2Log).toContain(`delete ${put?.slice(4)}`);
		expect(await deps.payloads.head(put?.slice(4) as string)).toBeNull();
	});

	it("keeps the R2 object when D1 throws after the event was committed", async () => {
		const base = testDeps({ queue: recordingQueue() });
		const p = await seedPipeline(base);
		const deps = {
			...base,
			db: new Proxy(base.db, {
				get(target, prop, receiver) {
					const value = Reflect.get(target, prop, receiver);
					if (prop !== "batch") return value;
					return async (...args: unknown[]) => {
						await (value as (...a: unknown[]) => Promise<unknown>).apply(
							target,
							args,
						);
						throw new Error("Network connection lost");
					};
				},
			}),
		} as typeof base;
		const res = await post(
			deps,
			`/in/${p.source.id}`,
			new Uint8Array(100_000).fill(0x61),
		);
		expect(res.status).toBe(503);
		const [event] = await eventsOf(base, p.source.id);
		expect(event?.r2Key).toBeTruthy();
		expect(await base.payloads.head(event.r2Key as string)).not.toBeNull();
	});

	it("keeps the R2 object when the D1 write fails and its outcome cannot be checked", async () => {
		const base = testDeps();
		const p = await seedPipeline(base);
		const deps = faultyDeps(base, {
			d1: [
				{ match: /insert into "webhook_events"/ },
				{ match: /from "webhook_events" where "webhook_events"."id"/ },
			],
		});
		const res = await post(
			deps,
			`/in/${p.source.id}`,
			new Uint8Array(100_000).fill(0x61),
		);
		expect(res.status).toBe(503);
		expect(deps.r2Log.some((l) => l.startsWith("delete "))).toBe(false);
	});

	it("returns 200 duplicate for a known provider event id and creates nothing", async () => {
		const queue = recordingQueue();
		const deps = testDeps({ queue });
		const p = await seedPipeline(deps, { source: withEventId });
		const first = await post(deps, `/in/${p.source.id}`, "{}", {
			"x-event-id": "e1",
		});
		const { event_id } = (await first.json()) as { event_id: string };
		const again = await post(deps, `/in/${p.source.id}`, "{}", {
			"x-event-id": "e1",
		});
		expect(again.status).toBe(200);
		expect(await again.json()).toEqual({ duplicate: true, event_id });
		expect(await eventsOf(deps, p.source.id)).toHaveLength(1);
		expect(await deliveriesOf(deps, event_id)).toHaveLength(1);
		expect(queue.sent).toHaveLength(1);
		expect(loggedLines().some((l) => l.msg === "ingress.duplicate")).toBe(true);
	});

	it("returns 200 for a large duplicate without touching R2", async () => {
		const deps = faultyDeps(testDeps(), {});
		const p = await seedPipeline(deps, { source: withEventId });
		await post(deps, `/in/${p.source.id}`, big(100_000), {
			"x-event-id": "e2",
		});
		const puts = deps.r2Log.length;
		const again = await post(deps, `/in/${p.source.id}`, big(100_000), {
			"x-event-id": "e2",
		});
		expect(again.status).toBe(200);
		expect(deps.r2Log).toHaveLength(puts);
	});

	it("returns 200 duplicate even when the first event's delivery failed", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps, { source: withEventId });
		const { eventId } = await seedDelivery(deps, p, {
			status: "failed_final",
			event: { providerEventId: "e3" },
		});
		const res = await post(deps, `/in/${p.source.id}`, "{}", {
			"x-event-id": "e3",
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ duplicate: true, event_id: eventId });
	});

	it("handles two concurrent duplicates: one event, no orphan R2 object", async () => {
		const deps = faultyDeps(testDeps(), {});
		const p = await seedPipeline(deps, { source: withEventId });
		const responses = await Promise.all([
			post(deps, `/in/${p.source.id}`, big(100_000), { "x-event-id": "race" }),
			post(deps, `/in/${p.source.id}`, big(100_000), { "x-event-id": "race" }),
		]);
		expect(responses.map((r) => r.status).sort()).toEqual([200, 202]);
		const events = await eventsOf(deps, p.source.id);
		expect(events).toHaveLength(1);
		const puts = deps.r2Log
			.filter((l) => l.startsWith("put "))
			.map((l) => l.slice(4));
		const deletes = deps.r2Log
			.filter((l) => l.startsWith("delete "))
			.map((l) => l.slice(7));
		expect(puts.filter((k) => !deletes.includes(k))).toEqual([events[0].r2Key]);
	});

	it("does not dedupe when the provider event id is absent", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps, { source: withEventId });
		await post(deps, `/in/${p.source.id}`, "{}");
		await post(deps, `/in/${p.source.id}`, "{}");
		expect(await eventsOf(deps, p.source.id)).toHaveLength(2);
	});

	it("does not dedupe the same provider event id across sources", async () => {
		const deps = testDeps();
		const a = await seedPipeline(deps, { source: withEventId });
		const b = await seedPipeline(deps, { source: withEventId });
		expect(
			(await post(deps, `/in/${a.source.id}`, "{}", { "x-event-id": "same" }))
				.status,
		).toBe(202);
		expect(
			(await post(deps, `/in/${b.source.id}`, "{}", { "x-event-id": "same" }))
				.status,
		).toBe(202);
	});

	it("stores a paused delivery and enqueues nothing for a paused destination", async () => {
		const queue = recordingQueue();
		const deps = testDeps({ queue });
		const p = await seedPipeline(deps, { destination: { status: "paused" } });
		const res = await post(deps, `/in/${p.source.id}`, "{}");
		expect(res.status).toBe(202);
		const { event_id } = (await res.json()) as { event_id: string };
		const [delivery] = await deliveriesOf(deps, event_id);
		expect(delivery.status).toBe("paused");
		expect(queue.sent).toHaveLength(0);
	});
});

describe("previous source secret", () => {
	const prev = "previous-source-secret-0123456789";

	async function seedWithPrev(deps: Deps, expiresAt: number) {
		const p = await seedPipeline(deps, { source: hmacSource });
		await deps.db
			.update(sources)
			.set({
				secretPrevEnc: await encryptSecret(
					deps.env,
					prev,
					aad.sourcePrev(p.source.id),
				),
				secretPrevExpiresAt: expiresAt,
			})
			.where(eq(sources.id, p.source.id));
		clearSourceCache();
		return p;
	}

	beforeEach(() => {
		resetRequestLogState();
	});

	it("accepts it during grace and logs the match", async () => {
		const deps = testDeps({ queue: recordingQueue() });
		const p = await seedWithPrev(deps, deps.now() + 3_600_000);
		const body = new TextEncoder().encode('{"a":1}');
		const res = await post(deps, `/in/${p.source.id}`, body, {
			"content-type": "application/json",
			"x-sig": await hmacHex(body, prev),
		});
		expect(res.status).toBe(202);
		expect(
			loggedLines().some((l) => l.msg === "ingress.verified_with_prev_secret"),
		).toBe(true);
	});

	it("rejects with 401 when neither the current nor the in-grace previous secret matches", async () => {
		const deps = testDeps({ queue: recordingQueue() });
		const p = await seedWithPrev(deps, deps.now() + 3_600_000);
		const body = new TextEncoder().encode('{"a":1}');
		const res = await post(deps, `/in/${p.source.id}`, body, {
			"x-sig": await hmacHex(body, "some-other-secret-0123456789"),
		});
		expect(res.status).toBe(401);
		expect(await eventsOf(deps, p.source.id)).toHaveLength(0);
		expect(
			loggedLines().some((l) => l.msg === "ingress.verified_with_prev_secret"),
		).toBe(false);
	});

	it("rejects it after grace", async () => {
		const deps = testDeps({ queue: recordingQueue() });
		const p = await seedWithPrev(deps, deps.now() - 1);
		const body = new TextEncoder().encode('{"a":1}');
		const res = await post(deps, `/in/${p.source.id}`, body, {
			"content-type": "application/json",
			"x-sig": await hmacHex(body, prev),
		});
		expect(res.status).toBe(401);
	});

	it("still accepts the current secret", async () => {
		const deps = testDeps({ queue: recordingQueue() });
		const p = await seedWithPrev(deps, deps.now() + 3_600_000);
		const body = new TextEncoder().encode('{"a":1}');
		const res = await post(deps, `/in/${p.source.id}`, body, {
			"content-type": "application/json",
			"x-sig": await hmacHex(body),
		});
		expect(res.status).toBe(202);
		expect(
			loggedLines().some((l) => l.msg === "ingress.verified_with_prev_secret"),
		).toBe(false);
	});
});

describe("ingress best-effort and lookup failures", () => {
	let spies: MockInstance<typeof console.log>[] = [];
	beforeEach(() => {
		clearSourceCache();
		resetRequestLogState();
		spies = (["log", "warn", "error"] as const).map((m) =>
			vi.spyOn(console, m).mockImplementation(() => {}),
		);
	});
	const logged = (msg: string) =>
		spies.some((s) =>
			s.mock.calls.some((c) => JSON.parse(c[0] as string).msg === msg),
		);

	const withEventId = {
		eventIdFrom: "header" as const,
		eventIdSelector: "x-event-id",
	};

	it("returns 503 and stores nothing when the duplicate lookup fails", async () => {
		const base = testDeps({ queue: recordingQueue() });
		const p = await seedPipeline(base, { source: withEventId });
		const deps = faultyDeps(base, {
			d1: [{ match: /^select .*"provider_event_id" = \?/ }],
		});
		const res = await post(deps, `/in/${p.source.id}`, "{}", {
			"x-event-id": "e-lookup",
		});
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: "unavailable" });
		expect(await eventsOf(base, p.source.id)).toHaveLength(0);
		expect((base.queue as RecordingQueue).sent).toHaveLength(0);
		expect(logged("ingress.lookup_failed")).toBe(true);
	});

	it("still returns 503 when the D1 write fails and the R2 cleanup fails too, leaving a harmless orphan", async () => {
		const base = testDeps({ queue: recordingQueue() });
		const p = await seedPipeline(base);
		const deps = faultyDeps(base, {
			d1: [{ match: /insert into "webhook_events"/ }],
			r2: [{ match: /^delete / }],
		});
		const res = await post(
			deps,
			`/in/${p.source.id}`,
			new Uint8Array(100_000).fill(0x61),
		);
		expect(res.status).toBe(503);
		expect(await eventsOf(base, p.source.id)).toHaveLength(0);
		expect((base.queue as RecordingQueue).sent).toHaveLength(0);
		const put = deps.r2Log.find((l) => l.startsWith("put "));
		const key = put?.slice(4) as string;
		expect(deps.r2Log).toContain(`delete ${key}`);
		expect(await base.payloads.head(key)).not.toBeNull();
		expect(logged("ingress.r2_cleanup_failed")).toBe(true);
	});

	it("returns 202 after the enqueue even when marking the delivery queued fails", async () => {
		const base = testDeps({ queue: recordingQueue() });
		const p = await seedPipeline(base);
		const deps = faultyDeps(base, {
			d1: [{ match: /^update "deliveries" set "status"/ }],
		});
		const res = await post(deps, `/in/${p.source.id}`, "{}");
		expect(res.status).toBe(202);
		const [event] = await eventsOf(base, p.source.id);
		const [delivery] = await base.db
			.select()
			.from(deliveries)
			.where(eq(deliveries.eventId, event.id));
		expect((base.queue as RecordingQueue).sent).toEqual([
			{ deliveryId: delivery.id },
		]);
		expect(delivery.status).toBe("pending");
		expect(delivery.enqueuedAt).toBeNull();
		expect(logged("ingress.mark_queued_failed")).toBe(true);
	});
});

async function requestRows(deps: Deps, sourceId: string) {
	await flushDeferred(deps);
	return deps.db
		.select()
		.from(ingressRequests)
		.where(eq(ingressRequests.sourceId, sourceId))
		.all();
}

async function sha256Of(bytes: Uint8Array): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)),
	);
	return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("ingress request log", () => {
	let errorSpy: MockInstance<typeof console.error>;
	beforeEach(() => {
		clearSourceCache();
		resetRequestLogState();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
	});

	const withEventId = {
		eventIdFrom: "header" as const,
		eventIdSelector: "x-event-id",
	};
	const big = (n: number) => new Uint8Array(n).fill(0x61);

	it("records unavailable limiter_failed when the limiter throws", async () => {
		const deps = testDeps({
			env: testEnv({
				INGRESS_LIMITER: {
					limit: async () => {
						throw new Error("limiter unavailable");
					},
				} as unknown as RateLimit,
			}),
		});
		const p = await seedPipeline(deps);
		expect((await post(deps, `/in/${p.source.id}`, "{}")).status).toBe(503);
		expect(await requestRows(deps, p.source.id)).toMatchObject([
			{
				projectId: p.project.id,
				outcome: "unavailable",
				httpStatus: 503,
				reason: "limiter_failed",
				eventId: null,
			},
		]);
	});

	it("records an aggregated rate_limited row when the limiter rejects", async () => {
		const deps = testDeps({
			env: testEnv({ INGRESS_LIMITER: denyAllLimiter }),
		});
		const p = await seedPipeline(deps);
		expect((await post(deps, `/in/${p.source.id}`, "{}")).status).toBe(429);
		expect(await requestRows(deps, p.source.id)).toMatchObject([
			{
				outcome: "rate_limited",
				httpStatus: 429,
				reason: null,
				aggregated: true,
				count: 1,
				headersJson: null,
			},
		]);
	});

	it("records invalid_request body_read_failed when the body read fails", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.error(new Error("client disconnected"));
			},
		});
		expect((await post(deps, `/in/${p.source.id}`, body)).status).toBe(400);
		expect(await requestRows(deps, p.source.id)).toMatchObject([
			{
				outcome: "invalid_request",
				httpStatus: 400,
				reason: "body_read_failed",
				aggregated: false,
				sizeBytes: null,
			},
		]);
	});

	it("records payload_too_large too_large when the body is over the cap", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps, { source: { maxBodyBytes: 10 } });
		expect(
			(await post(deps, `/in/${p.source.id}`, "x".repeat(11))).status,
		).toBe(413);
		expect(await requestRows(deps, p.source.id)).toMatchObject([
			{
				outcome: "payload_too_large",
				httpStatus: 413,
				reason: "too_large",
				aggregated: false,
			},
		]);
	});

	it("records unauthorized with the verifier reason", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps, { source: hmacSource });
		const res = await post(deps, `/in/${p.source.id}`, "{}", {
			"x-sig": "00".repeat(32),
		});
		expect(res.status).toBe(401);
		expect(await requestRows(deps, p.source.id)).toMatchObject([
			{
				outcome: "unauthorized",
				httpStatus: 401,
				reason: "mismatch",
				providerEventId: null,
				eventId: null,
			},
		]);
	});

	it("records duplicate with the existing event on the pre-check", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps, { source: withEventId });
		const first = await post(deps, `/in/${p.source.id}`, "{}", {
			"x-event-id": "e1",
		});
		const { event_id } = (await first.json()) as { event_id: string };
		const again = await post(deps, `/in/${p.source.id}`, "{}", {
			"x-event-id": "e1",
		});
		expect(again.status).toBe(200);
		const rows = await requestRows(deps, p.source.id);
		expect(rows.filter((r) => r.outcome === "duplicate")).toMatchObject([
			{
				httpStatus: 200,
				reason: null,
				eventId: event_id,
				providerEventId: "e1",
				sizeBytes: 2,
			},
		]);
	});

	it("records duplicate when the insert fails and the event is found afterwards", async () => {
		const base = testDeps();
		const p = await seedPipeline(base, { source: withEventId });
		const deps = {
			...base,
			db: new Proxy(base.db, {
				get(target, prop, receiver) {
					const value = Reflect.get(target, prop, receiver);
					if (prop !== "batch") return value;
					return async (...args: unknown[]) => {
						await (value as (...a: unknown[]) => Promise<unknown>).apply(
							target,
							args,
						);
						throw new Error("Network connection lost");
					};
				},
			}),
		} as typeof base;
		const res = await post(deps, `/in/${p.source.id}`, "{}", {
			"x-event-id": "e-after",
		});
		expect(res.status).toBe(200);
		const { event_id } = (await res.json()) as { event_id: string };
		expect(await requestRows(base, p.source.id)).toMatchObject([
			{
				outcome: "duplicate",
				httpStatus: 200,
				eventId: event_id,
				providerEventId: "e-after",
				sizeBytes: 2,
			},
		]);
	});

	it("records unavailable lookup_failed when the duplicate lookup throws", async () => {
		const base = testDeps();
		const p = await seedPipeline(base, { source: withEventId });
		const deps = faultyDeps(base, {
			d1: [{ match: /^select .*"provider_event_id" = \?/ }],
		});
		const res = await post(deps, `/in/${p.source.id}`, "{}", {
			"x-event-id": "e-lookup",
		});
		expect(res.status).toBe(503);
		expect(await requestRows(base, p.source.id)).toMatchObject([
			{
				outcome: "unavailable",
				httpStatus: 503,
				reason: "lookup_failed",
				sizeBytes: 2,
				payloadSha256: null,
			},
		]);
	});

	it("records unavailable r2_put_failed with the size and hash", async () => {
		const deps = faultyDeps(testDeps(), { r2: [{ match: /^put / }] });
		const p = await seedPipeline(deps);
		const body = big(100_000);
		expect((await post(deps, `/in/${p.source.id}`, body)).status).toBe(503);
		expect(await requestRows(deps, p.source.id)).toMatchObject([
			{
				outcome: "unavailable",
				httpStatus: 503,
				reason: "r2_put_failed",
				eventId: null,
				sizeBytes: 100_000,
				payloadSha256: await sha256Of(body),
			},
		]);
	});

	it("records unavailable store_failed when the D1 write fails", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const res = await post(
			{ ...deps, db: withFailingBatch(deps.db) },
			`/in/${p.source.id}`,
			"{}",
		);
		expect(res.status).toBe(503);
		expect(await requestRows(deps, p.source.id)).toMatchObject([
			{
				outcome: "unavailable",
				httpStatus: 503,
				reason: "store_failed",
				eventId: null,
				sizeBytes: 2,
				payloadSha256: await sha256Of(new TextEncoder().encode("{}")),
			},
		]);
	});

	it("records accepted with the new event, provider id, size, and hash", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps, { source: withEventId });
		const body = new TextEncoder().encode('{"a":1}');
		const res = await post(deps, `/in/${p.source.id}`, body, {
			"content-type": "application/json",
			"x-event-id": "e-ok",
		});
		expect(res.status).toBe(202);
		const { event_id } = (await res.json()) as { event_id: string };
		const [event] = await eventsOf(deps, p.source.id);
		const rows = await requestRows(deps, p.source.id);
		expect(rows).toMatchObject([
			{
				projectId: p.project.id,
				outcome: "accepted",
				httpStatus: 202,
				reason: null,
				eventId: event_id,
				providerEventId: "e-ok",
				contentType: "application/json",
				sizeBytes: body.byteLength,
				payloadSha256: await sha256Of(body),
				aggregated: false,
				count: 1,
			},
		]);
		expect(rows[0].receivedAt).toBeLessThanOrEqual(event.receivedAt);
		expect(rows[0].id).toMatch(/^req_/);
	});

	it("records accepted for a paused destination", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps, { destination: { status: "paused" } });
		const res = await post(deps, `/in/${p.source.id}`, "{}");
		expect(res.status).toBe(202);
		const { event_id } = (await res.json()) as { event_id: string };
		expect(await requestRows(deps, p.source.id)).toMatchObject([
			{ outcome: "accepted", httpStatus: 202, eventId: event_id },
		]);
	});

	it("records unavailable enqueue_failed with the stored event", async () => {
		const deps = testDeps({ queue: recordingQueue({ fail: true }) });
		const p = await seedPipeline(deps);
		expect((await post(deps, `/in/${p.source.id}`, "{}")).status).toBe(503);
		const [event] = await eventsOf(deps, p.source.id);
		expect(await requestRows(deps, p.source.id)).toMatchObject([
			{
				outcome: "unavailable",
				httpStatus: 503,
				reason: "enqueue_failed",
				eventId: event.id,
				sizeBytes: 2,
				payloadSha256: await sha256Of(new TextEncoder().encode("{}")),
			},
		]);
	});

	it("does not log unknown, disabled, or malformed sources", async () => {
		const deps = testDeps();
		const unknown = "src_01JAAAAAAAAAAAAAAAAAAAAAAA";
		expect((await post(deps, "/in/not-an-id", "{}")).status).toBe(404);
		expect((await post(deps, `/in/${unknown}`, "{}")).status).toBe(404);
		const disabled = await seedPipeline(deps, {
			source: { status: "disabled" },
		});
		expect((await post(deps, `/in/${disabled.source.id}`, "{}")).status).toBe(
			404,
		);
		const brokenLookup = await seedPipeline(deps);
		const broken: Deps = {
			...deps,
			db: new Proxy(deps.db, {
				get(target, prop, receiver) {
					if (prop === "select" || prop === "query")
						throw new Error("D1_ERROR: simulated outage");
					return Reflect.get(target, prop, receiver);
				},
			}),
		};
		expect(
			(await post(broken, `/in/${brokenLookup.source.id}`, "{}")).status,
		).toBe(503);
		for (const id of [
			"not-an-id",
			unknown,
			disabled.source.id,
			brokenLookup.source.id,
		]) {
			expect(await requestRows(deps, id)).toEqual([]);
		}
	});

	it("stores redacted headers and never the body", async () => {
		const deps = testDeps();
		const p = await seedPipeline(deps, { source: hmacSource });
		const marker = "body-marker-never-logged";
		const body = new TextEncoder().encode(JSON.stringify({ marker }));
		const headers = {
			"content-type": "application/json",
			authorization: "Bearer leak",
			"x-trace": "keep-me",
		};
		const ok = await post(deps, `/in/${p.source.id}`, body, {
			...headers,
			"x-sig": await hmacHex(body),
		});
		expect(ok.status).toBe(202);
		const bad = await post(deps, `/in/${p.source.id}`, body, {
			...headers,
			"x-sig": "00".repeat(32),
		});
		expect(bad.status).toBe(401);
		const rows = await requestRows(deps, p.source.id);
		expect(rows.map((r) => r.outcome).sort()).toEqual([
			"accepted",
			"unauthorized",
		]);
		for (const row of rows) {
			expect(row.headersJson).toMatchObject({
				"x-sig": "[REDACTED]",
				authorization: "[REDACTED]",
				"x-trace": "keep-me",
			});
			expect(JSON.stringify(row)).not.toContain(marker);
			expect(JSON.stringify(row)).not.toContain("Bearer leak");
		}
	});

	it("ingress response is unchanged when the log insert fails", async () => {
		const base = testDeps();
		const p = await seedPipeline(base, { source: hmacSource });
		const deps = faultyDeps(base, {
			d1: [{ match: /insert into "ingress_requests"/ }],
		});
		const body = new TextEncoder().encode("{}");
		const ok = await post(deps, `/in/${p.source.id}`, body, {
			"x-sig": await hmacHex(body),
		});
		expect(ok.status).toBe(202);
		const { event_id } = (await ok.json()) as { event_id: string };
		expect(event_id).toMatch(/^evt_/);
		const bad = await post(deps, `/in/${p.source.id}`, body, {
			"x-sig": "00".repeat(32),
		});
		expect(bad.status).toBe(401);
		expect(await bad.json()).toEqual({ error: "unauthorized" });
		expect(await requestRows(base, p.source.id)).toEqual([]);
		const failures = errorSpy.mock.calls
			.map((c) => JSON.parse(c[0] as string))
			.filter((l) => l.msg === "ingress.request_log_failed");
		expect(failures.map((l) => l.outcome).sort()).toEqual([
			"accepted",
			"unauthorized",
		]);
	});
});
