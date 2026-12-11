import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ingressRequests } from "../../src/core/db/schema";
import type { Logger } from "../../src/core/log";
import type { Db, Deps } from "../../src/deps";
import {
	capHeaders,
	createRequestLog,
	FLUSH_INTERVAL_MS,
	FULL_ROW_LIMIT,
	HEADER_CAP_BYTES,
	type RequestLogEntry,
	resetRequestLogState,
	WINDOW_MS,
} from "../../src/ingress/request-log";
import { flushDeferred, testDeps } from "../helpers/deps";
import { seedPipeline } from "../helpers/seed";

const T0 = 1_700_000_000_000;

function fakeLogger() {
	return {
		debug: vi.fn<Logger["debug"]>(),
		info: vi.fn<Logger["info"]>(),
		warn: vi.fn<Logger["warn"]>(),
		error: vi.fn<Logger["error"]>(),
	};
}

function byteLength(value: unknown): number {
	return new TextEncoder().encode(JSON.stringify(value)).length;
}

async function setup(overrides: Partial<Deps> = {}) {
	let now = T0;
	const deps = testDeps({ now: () => now, ...overrides });
	const p = await seedPipeline(deps);
	const logger = fakeLogger();
	const record = (entry: RequestLogEntry, sourceId = p.source.id) =>
		createRequestLog(deps, logger, {
			projectId: p.project.id,
			sourceId,
			receivedAt: now,
			headers: { "content-type": "application/json" },
			contentType: "application/json",
		}).record(entry);
	const advance = (ms: number) => {
		now += ms;
	};
	const rows = async (sourceId = p.source.id) => {
		await flushDeferred(deps);
		return deps.db
			.select()
			.from(ingressRequests)
			.where(eq(ingressRequests.sourceId, sourceId))
			.orderBy(asc(ingressRequests.receivedAt), asc(ingressRequests.id))
			.all();
	};
	const settle = () => flushDeferred(deps);
	return { deps, p, logger, record, advance, rows, settle };
}

async function setupFirstInsertFailing() {
	let failures = 0;
	const env = testDeps().env;
	const realDb = testDeps({ env }).db;
	const flakyDb = new Proxy(realDb, {
		get(target, prop, receiver) {
			if (prop === "insert" && failures > 0) {
				failures--;
				return () => ({
					values: () => Promise.reject(new Error("D1_ERROR: insert failed")),
				});
			}
			return Reflect.get(target, prop, receiver);
		},
	}) as Db;
	const ctx = await setup({ env, db: flakyDb });
	failures = 1;
	const rateLimited = () =>
		ctx.record({ outcome: "rate_limited", httpStatus: 429 });
	return { ...ctx, record: rateLimited };
}

const unauthorized: RequestLogEntry = {
	outcome: "unauthorized",
	httpStatus: 401,
	reason: "mismatch",
};

function repeat(times: number, fn: () => void) {
	for (let i = 0; i < times; i++) {
		fn();
	}
}

beforeEach(() => {
	resetRequestLogState();
});

describe("request log constants", () => {
	it("uses the bounded values", () => {
		expect(HEADER_CAP_BYTES).toBe(8192);
		expect(FULL_ROW_LIMIT).toBe(20);
		expect(WINDOW_MS).toBe(60_000);
		expect(FLUSH_INTERVAL_MS).toBe(10_000);
	});
});

describe("capHeaders", () => {
	it("capHeaders keeps small headers untouched", () => {
		const headers = { "content-type": "application/json", "x-a": "1" };
		expect(capHeaders(headers)).toEqual({ headers, truncated: false });
	});

	it("capHeaders drops the largest values first and stays under 8 KB", () => {
		const headers: Record<string, string> = {};
		for (let i = 0; i < 50; i++) {
			headers[`x-big-${i}`] = "a".repeat(1000);
		}
		headers["x-small"] = "s";
		headers["x-medium"] = "m".repeat(10);
		const result = capHeaders(headers);
		expect(result.truncated).toBe(true);
		expect(byteLength(result.headers)).toBeLessThanOrEqual(8192);
		expect(result.headers["x-small"]).toBe("s");
		expect(result.headers["x-medium"]).toBe("m".repeat(10));
		expect(Object.keys(result.headers).length).toBeGreaterThan(2);
	});

	it("drops by UTF-8 value size, not character count", () => {
		const headers = { "x-a": "é".repeat(12), "x-b": "b".repeat(20) };
		const result = capHeaders(headers, 40);
		expect(result).toEqual({
			headers: { "x-b": "b".repeat(20) },
			truncated: true,
		});
	});

	it("counts UTF-8 bytes, not characters", () => {
		const headers = { "x-a": "é".repeat(30), "x-b": "b" };
		const result = capHeaders(headers, 40);
		expect(result).toEqual({ headers: { "x-b": "b" }, truncated: true });
	});
});

describe("createRequestLog", () => {
	it("writes a full row for accepted with event id and sha", async () => {
		const { p, record, rows } = await setup();
		record({
			outcome: "accepted",
			httpStatus: 202,
			eventId: "evt_1",
			providerEventId: "prov_1",
			sizeBytes: 12,
			payloadSha256: "abc123",
		});
		const [row] = await rows();
		expect(row).toMatchObject({
			projectId: p.project.id,
			sourceId: p.source.id,
			receivedAt: T0,
			outcome: "accepted",
			httpStatus: 202,
			reason: null,
			eventId: "evt_1",
			providerEventId: "prov_1",
			headersJson: { "content-type": "application/json" },
			headersTruncated: false,
			contentType: "application/json",
			sizeBytes: 12,
			payloadSha256: "abc123",
			count: 1,
			aggregated: false,
		});
		expect(row.id.startsWith("req_")).toBe(true);
	});

	it("marks truncated headers on a full row", async () => {
		const { deps, p, logger, rows } = await setup();
		const headers: Record<string, string> = {};
		for (let i = 0; i < 20; i++) {
			headers[`x-big-${i}`] = "a".repeat(1000);
		}
		createRequestLog(deps, logger, {
			projectId: p.project.id,
			sourceId: p.source.id,
			receivedAt: T0,
			headers,
			contentType: null,
		}).record({ outcome: "duplicate", httpStatus: 200 });
		const [row] = await rows();
		expect(row.headersTruncated).toBe(true);
		expect(byteLength(row.headersJson)).toBeLessThanOrEqual(8192);
	});

	it("allows 20 full unauthorized rows per source per window, then aggregates", async () => {
		const { record, advance, rows } = await setup();
		repeat(25, () => record(unauthorized));
		let all = await rows();
		expect(all.filter((r) => !r.aggregated)).toHaveLength(20);
		const aggregated = all.filter((r) => r.aggregated);
		expect(aggregated).toHaveLength(1);
		expect(aggregated[0]).toMatchObject({
			outcome: "unauthorized",
			httpStatus: 401,
			count: 1,
			headersJson: null,
		});
		advance(10_000);
		record(unauthorized);
		all = await rows();
		expect(all.filter((r) => r.aggregated)).toMatchObject([{ count: 6 }]);
	});

	it("throttles limiter_failed through the shared budget and aggregates it with a fixed reason", async () => {
		const { record, rows } = await setup();
		const limiterFailed: RequestLogEntry = {
			outcome: "unavailable",
			httpStatus: 503,
			reason: "limiter_failed",
		};
		repeat(25, () => record(limiterFailed));
		const all = await rows();
		expect(all.filter((r) => !r.aggregated)).toHaveLength(20);
		expect(all.filter((r) => r.aggregated)).toMatchObject([
			{ outcome: "unavailable", reason: "limiter_failed", count: 1 },
		]);
	});

	it("does not throttle other unavailable reasons", async () => {
		const { record, rows } = await setup();
		repeat(25, () =>
			record({
				outcome: "unavailable",
				httpStatus: 503,
				reason: "store_failed",
			}),
		);
		const all = await rows();
		expect(all.filter((r) => !r.aggregated)).toHaveLength(25);
	});

	it("stores a null reason on aggregated unauthenticated rows", async () => {
		const { record, rows } = await setup();
		repeat(21, () => record(unauthorized));
		const aggregated = (await rows()).filter((r) => r.aggregated);
		expect(aggregated).toMatchObject([{ reason: null }]);
	});

	it("truncates content_type to 256 characters on full and aggregated rows", async () => {
		const { deps, p, logger, rows } = await setup();
		const log = createRequestLog(deps, logger, {
			projectId: p.project.id,
			sourceId: p.source.id,
			receivedAt: T0,
			headers: {},
			contentType: "x".repeat(300),
		});
		log.record({ outcome: "rate_limited", httpStatus: 429 });
		log.record({ outcome: "accepted", httpStatus: 202 });
		const all = await rows();
		expect(all).toHaveLength(2);
		for (const row of all) {
			expect(row.contentType).toBe("x".repeat(256));
		}
	});

	it("does not flush before the flush interval", async () => {
		const { record, advance, rows, settle } = await setup();
		repeat(23, () => record(unauthorized));
		await settle();
		advance(9_999);
		record(unauthorized);
		const all = await rows();
		expect(all.filter((r) => r.aggregated)).toMatchObject([{ count: 1 }]);
	});

	it("the 20-row budget is shared by unauthorized, invalid_request, and payload_too_large", async () => {
		const { record, rows } = await setup();
		repeat(10, () => record(unauthorized));
		repeat(5, () =>
			record({
				outcome: "invalid_request",
				httpStatus: 400,
				reason: "body_read_failed",
			}),
		);
		repeat(5, () =>
			record({
				outcome: "payload_too_large",
				httpStatus: 413,
				reason: "too_large",
			}),
		);
		record(unauthorized);
		record({ outcome: "invalid_request", httpStatus: 400 });
		record({ outcome: "payload_too_large", httpStatus: 413 });
		const all = await rows();
		expect(all.filter((r) => !r.aggregated)).toHaveLength(20);
		expect(
			all
				.filter((r) => r.aggregated)
				.map((r) => r.outcome)
				.sort(),
		).toEqual(["invalid_request", "payload_too_large", "unauthorized"]);
	});

	it("a new window resets the budget and flushes the old remainder", async () => {
		const { record, advance, rows, settle } = await setup();
		repeat(23, () => record(unauthorized));
		await settle();
		advance(WINDOW_MS);
		repeat(21, () => record(unauthorized));
		const all = await rows();
		expect(all.filter((r) => !r.aggregated)).toHaveLength(40);
		expect(
			all
				.filter((r) => r.aggregated)
				.map((r) => ({ receivedAt: r.receivedAt, count: r.count })),
		).toEqual([
			{ receivedAt: T0, count: 3 },
			{ receivedAt: T0 + WINDOW_MS, count: 1 },
		]);
	});

	it("rate_limited is always aggregated with null headers", async () => {
		const { record, advance, rows, settle } = await setup();
		record({ outcome: "rate_limited", httpStatus: 429 });
		await settle();
		advance(1_000);
		record({ outcome: "rate_limited", httpStatus: 429 });
		advance(WINDOW_MS);
		record({ outcome: "rate_limited", httpStatus: 429 });
		const all = await rows();
		expect(
			all.map((r) => ({
				outcome: r.outcome,
				aggregated: r.aggregated,
				headersJson: r.headersJson,
				receivedAt: r.receivedAt,
				count: r.count,
			})),
		).toEqual([
			{
				outcome: "rate_limited",
				aggregated: true,
				headersJson: null,
				receivedAt: T0,
				count: 2,
			},
			{
				outcome: "rate_limited",
				aggregated: true,
				headersJson: null,
				receivedAt: T0 + 1_000 + WINDOW_MS,
				count: 1,
			},
		]);
	});

	it("starts a new window without a flush when nothing is pending", async () => {
		const { record, advance, rows } = await setup();
		record({ outcome: "rate_limited", httpStatus: 429 });
		advance(WINDOW_MS);
		record({ outcome: "rate_limited", httpStatus: 429 });
		const all = await rows();
		expect(all.map((r) => r.count)).toEqual([1, 1]);
	});

	it("keeps pending counts until the aggregated row insert has resolved", async () => {
		const { record, advance, rows, settle } = await setup();
		const rateLimited: RequestLogEntry = {
			outcome: "rate_limited",
			httpStatus: 429,
		};
		record(rateLimited);
		advance(FLUSH_INTERVAL_MS);
		record(rateLimited);
		record(rateLimited);
		expect((await rows()).map((r) => r.count)).toEqual([1]);
		await settle();
		record(rateLimited);
		expect((await rows()).map((r) => r.count)).toEqual([4]);
	});

	it("budgets are per source", async () => {
		const { deps, record, rows } = await setup();
		const other = await seedPipeline(deps);
		repeat(21, () => record(unauthorized));
		repeat(20, () => record(unauthorized, other.source.id));
		expect((await rows()).filter((r) => r.aggregated)).toHaveLength(1);
		expect(
			(await rows(other.source.id)).filter((r) => r.aggregated),
		).toHaveLength(0);
	});

	it("a failed aggregated insert is logged once and the next request starts a new row", async () => {
		const { record, advance, rows, settle, logger } =
			await setupFirstInsertFailing();
		record();
		record();
		await settle();
		advance(FLUSH_INTERVAL_MS);
		record();
		expect(await rows()).toMatchObject([
			{ aggregated: true, count: 1, receivedAt: T0 + FLUSH_INTERVAL_MS },
		]);
		expect(logger.error).toHaveBeenCalledTimes(1);
	});

	it("a failed insert from an old window does not evict the new window", async () => {
		const { record, advance, rows, settle, logger } =
			await setupFirstInsertFailing();
		record();
		advance(WINDOW_MS);
		record();
		await settle();
		advance(FLUSH_INTERVAL_MS);
		record();
		expect(await rows()).toMatchObject([
			{ aggregated: true, count: 2, receivedAt: T0 + WINDOW_MS },
		]);
		expect(logger.error).toHaveBeenCalledTimes(1);
	});

	it("insert failure is logged and does not throw", async () => {
		const base = testDeps();
		const failingDb = new Proxy(base.db, {
			get(target, prop, receiver) {
				if (prop === "insert") {
					return () => ({
						values: () => Promise.reject(new Error("D1_ERROR: insert failed")),
					});
				}
				return Reflect.get(target, prop, receiver);
			},
		}) as Db;
		const deps = testDeps({ env: base.env, db: failingDb });
		const logger = fakeLogger();
		expect(() =>
			createRequestLog(deps, logger, {
				projectId: "prj_x",
				sourceId: "src_x",
				receivedAt: T0,
				headers: {},
				contentType: null,
			}).record(unauthorized),
		).not.toThrow();
		await flushDeferred(deps);
		expect(logger.error).toHaveBeenCalledWith("ingress.request_log_failed", {
			source_id: "src_x",
			outcome: "unauthorized",
			error: "Error: D1_ERROR: insert failed",
		});
	});
});
