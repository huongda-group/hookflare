import { createExecutionContext } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deliveries, settings } from "../src/core/db/schema";
import { HEARTBEAT_KEY, readHeartbeat } from "../src/core/heartbeat";
import * as depsModule from "../src/deps";
import worker from "../src/index";
import { ROLLUP_CRON } from "../src/jobs/scheduled";
import { testDeps } from "./helpers/deps";
import { testEnv } from "./helpers/env";
import { fakeBatch, fakeMessage } from "./helpers/queue";
import { seedDelivery, seedPipeline } from "./helpers/seed";

vi.mock("../src/deps", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/deps")>();
	return { ...actual, createDeps: vi.fn(actual.createDeps) };
});

const UNWRAPPED_ENTRY = "../src/index.ts?unwrapped";

async function unwrappedWorker() {
	const module = (await import(
		UNWRAPPED_ENTRY
	)) as typeof import("../src/index");
	return module.default;
}

function fakeCtx() {
	return {
		waitUntil: vi.fn(),
		passThroughOnException: vi.fn(),
	} as unknown as ExecutionContext;
}

describe("worker entry", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each(["hookflare-deliveries-dlq", "hookflare-deliveries-dlq-staging"])(
		"routes the %s batch to the DLQ consumer",
		async (queue) => {
			vi.spyOn(console, "log").mockImplementation(() => {});
			const deps = testDeps();
			const p = await seedPipeline(deps);
			const { deliveryId } = await seedDelivery(deps, p, {
				status: "retrying",
			});
			const msg = fakeMessage({ deliveryId });
			await worker.queue?.(
				fakeBatch(queue, [msg]),
				testEnv(),
				createExecutionContext(),
			);
			const [d] = await deps.db
				.select()
				.from(deliveries)
				.where(eq(deliveries.id, deliveryId));
			expect(d.status).toBe("dead");
			expect(msg.ack).toHaveBeenCalled();
		},
	);

	it("routes any other queue to the delivery consumer", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const deps = testDeps();
		const p = await seedPipeline(deps);
		const { deliveryId } = await seedDelivery(deps, p, {
			status: "delivered",
		});
		const msg = fakeMessage({ deliveryId });
		await worker.queue?.(
			fakeBatch("hookflare-deliveries-staging", [msg]),
			testEnv(),
			createExecutionContext(),
		);
		const [d] = await deps.db
			.select()
			.from(deliveries)
			.where(eq(deliveries.id, deliveryId));
		expect(d.status).toBe("delivered");
		expect(msg.ack).toHaveBeenCalled();
	});

	it("dispatches the scheduled cron to its job and records the heartbeat", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		const deps = testDeps();
		await deps.db.delete(settings).where(eq(settings.key, HEARTBEAT_KEY));
		const before = Date.now();
		await worker.scheduled?.(
			{ cron: ROLLUP_CRON, scheduledTime: before, noRetry() {} },
			testEnv(),
			createExecutionContext(),
		);
		const jobs = await readHeartbeat(deps.db);
		expect(jobs?.rollup_at).toBeGreaterThanOrEqual(before);
		expect(jobs?.reconcile_at).toBeUndefined();
		await deps.db.delete(settings).where(eq(settings.key, HEARTBEAT_KEY));
	});

	it("forwards the execution context to createDeps for queue batches", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const ctx = fakeCtx();
		const env = testEnv();
		await (await unwrappedWorker()).queue?.(
			fakeBatch("hookflare-deliveries-staging", []),
			env,
			ctx,
		);
		expect(vi.mocked(depsModule.createDeps).mock.lastCall?.[1]).toBe(ctx);
	});

	it("forwards the execution context to createDeps for scheduled runs", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		const ctx = fakeCtx();
		const env = testEnv();
		await (await unwrappedWorker()).scheduled?.(
			{ cron: ROLLUP_CRON, scheduledTime: Date.now(), noRetry() {} },
			env,
			ctx,
		);
		expect(vi.mocked(depsModule.createDeps).mock.lastCall?.[1]).toBe(ctx);
	});
});
