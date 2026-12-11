import { drizzle } from "drizzle-orm/d1";
import { vi } from "vitest";
import * as schema from "../../src/core/db/schema";
import type { Db, DeliveryMessage, Deps } from "../../src/deps";
import { testEnv } from "./env";

export const PUBLIC_IP = "93.184.216.34";

export type RecordingQueue = Queue<DeliveryMessage> & {
	sent: DeliveryMessage[];
	delays: (number | undefined)[];
};

export function recordingQueue(
	options: { fail?: boolean } = {},
): RecordingQueue {
	const sent: DeliveryMessage[] = [];
	const delays: (number | undefined)[] = [];
	const queue = {
		sent,
		delays,
		async send(body: DeliveryMessage, opts?: QueueSendOptions) {
			if (options.fail) {
				throw new Error("queue unavailable");
			}
			sent.push(body);
			delays.push(opts?.delaySeconds);
		},
		async sendBatch(messages: Iterable<MessageSendRequest<DeliveryMessage>>) {
			for (const m of messages) {
				await queue.send(m.body, { delaySeconds: m.delaySeconds });
			}
		},
	};
	return queue as unknown as RecordingQueue;
}

export function fakeArchive(status = "complete") {
	const created: string[] = [];
	const archive = {
		created,
		async create(opts?: { id?: string }) {
			const id = opts?.id ?? crypto.randomUUID();
			if (created.includes(id))
				throw new Error(`instance.already_exists: ${id}`);
			created.push(id);
			return { id };
		},
		async get(id: string) {
			if (!created.includes(id) && status === "missing")
				throw new Error("instance.not_found");
			return { id, status: async () => ({ status }) };
		},
	};
	return archive as unknown as Workflow & { created: string[] };
}

export function fakeBackup(status = "complete") {
	return fakeArchive(status) as unknown as Workflow & { created: string[] };
}

const deferredByDeps = new WeakMap<Deps, Promise<unknown>[]>();

export async function flushDeferred(deps: Deps): Promise<void> {
	const deferred = deferredByDeps.get(deps) ?? [];
	let settled = 0;
	while (settled < deferred.length) {
		const batch = deferred.slice(settled);
		settled = deferred.length;
		await Promise.allSettled(batch);
	}
}

export function testDeps(overrides: Partial<Deps> = {}): Deps {
	const env = overrides.env ?? testEnv();
	const deferred: Promise<unknown>[] = [];
	const deps: Deps = {
		db: drizzle(env.DB, { schema }),
		queue: recordingQueue(),
		payloads: env.PAYLOADS,
		fetch: vi.fn(
			async () => new Response("ok", { status: 200 }),
		) as unknown as typeof fetch,
		resolveDns: vi.fn(async () => [PUBLIC_IP]),
		now: () => Date.now(),
		limiter: () => {
			throw new Error("limiter not stubbed: use fakeLimiter()");
		},
		archive: fakeArchive(),
		backups: env.BACKUPS,
		backup: fakeBackup(),
		defer: (work) => {
			deferred.push(work);
		},
		env,
		...overrides,
	};
	deferredByDeps.set(deps, deferred);
	return deps;
}

export function withFailingBatch(db: Db): Db {
	return new Proxy(db, {
		get(target, prop, receiver) {
			if (prop === "batch") {
				return () => Promise.reject(new Error("D1_ERROR: simulated outage"));
			}
			return Reflect.get(target, prop, receiver);
		},
	});
}
