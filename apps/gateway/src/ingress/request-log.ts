import type { IngressOutcome } from "@hookflare/shared";
import {
	addIngressRequestCount,
	insertIngressRequest,
} from "../core/db/ingress-requests";
import { newId } from "../core/ids";
import type { Logger } from "../core/log";
import type { Deps } from "../deps";

export const HEADER_CAP_BYTES = 8192;
export const FULL_ROW_LIMIT = 20;
export const WINDOW_MS = 60_000;
export const FLUSH_INTERVAL_MS = 10_000;
export const CONTENT_TYPE_CAP = 256;

export type RequestLogBase = {
	projectId: string;
	sourceId: string;
	receivedAt: number;
	headers: Record<string, string>;
	contentType: string | null;
};

export type RequestLogEntry = {
	outcome: IngressOutcome;
	httpStatus: number;
	reason?: string;
	eventId?: string;
	providerEventId?: string | null;
	sizeBytes?: number;
	payloadSha256?: string;
};

type AggState = {
	rowId: string;
	windowStart: number;
	pending: number;
	lastFlush: number;
	ready: boolean;
};

type Budget = { windowStart: number; used: number };

const UNAUTHENTICATED_OUTCOMES = new Set<IngressOutcome>([
	"unauthorized",
	"invalid_request",
	"payload_too_large",
]);

const LIMITER_FAILED = "limiter_failed";

const aggregates = new Map<string, AggState>();
const budgets = new Map<string, Budget>();
const encoder = new TextEncoder();

export function resetRequestLogState(): void {
	aggregates.clear();
	budgets.clear();
}

function serializedBytes(headers: Record<string, string>): number {
	return encoder.encode(JSON.stringify(headers)).length;
}

export function capHeaders(
	headers: Record<string, string>,
	maxBytes = HEADER_CAP_BYTES,
): { headers: Record<string, string>; truncated: boolean } {
	if (serializedBytes(headers) <= maxBytes) {
		return { headers, truncated: false };
	}
	const largestFirst = Object.entries(headers)
		.map(([name, value]) => ({ name, bytes: encoder.encode(value).length }))
		.sort((a, b) => b.bytes - a.bytes)
		.map(({ name }) => name);
	const dropped = new Set<string>();
	let kept = headers;
	for (const key of largestFirst) {
		if (serializedBytes(kept) <= maxBytes) {
			break;
		}
		dropped.add(key);
		kept = Object.fromEntries(
			Object.entries(headers).filter(([name]) => !dropped.has(name)),
		);
	}
	return { headers: kept, truncated: true };
}

function takeFullRowBudget(sourceId: string, now: number): boolean {
	const current = budgets.get(sourceId);
	const budget =
		current && now - current.windowStart < WINDOW_MS
			? current
			: { windowStart: now, used: 0 };
	budgets.set(sourceId, budget);
	if (budget.used >= FULL_ROW_LIMIT) {
		return false;
	}
	budget.used++;
	return true;
}

function isThrottled(entry: RequestLogEntry): boolean {
	return (
		UNAUTHENTICATED_OUTCOMES.has(entry.outcome) ||
		(entry.outcome === "unavailable" && entry.reason === LIMITER_FAILED)
	);
}

function shouldAggregate(
	entry: RequestLogEntry,
	sourceId: string,
	now: number,
): boolean {
	if (entry.outcome === "rate_limited") {
		return true;
	}
	if (isThrottled(entry)) {
		return !takeFullRowBudget(sourceId, now);
	}
	return false;
}

function aggregateKey(sourceId: string, entry: RequestLogEntry): string {
	return entry.outcome === "unavailable"
		? `${sourceId}:unavailable:${entry.reason}`
		: `${sourceId}:${entry.outcome}`;
}

export function createRequestLog(
	deps: Deps,
	logger: Logger,
	base: RequestLogBase,
): { record(entry: RequestLogEntry): void } {
	const cappedContentType =
		base.contentType?.slice(0, CONTENT_TYPE_CAP) ?? null;
	const guarded = (entry: RequestLogEntry, work: Promise<void>) => {
		deps.defer(
			work.catch((err) =>
				logger.error("ingress.request_log_failed", {
					source_id: base.sourceId,
					outcome: entry.outcome,
					error: String(err),
				}),
			),
		);
	};

	const flush = (entry: RequestLogEntry, state: AggState, now: number) => {
		if (!state.ready) {
			return;
		}
		const delta = state.pending;
		state.pending = 0;
		state.lastFlush = now;
		guarded(entry, addIngressRequestCount(deps.db, state.rowId, delta));
	};

	const startWindow = (entry: RequestLogEntry, key: string, now: number) => {
		const state: AggState = {
			rowId: newId("req", now),
			windowStart: now,
			pending: 0,
			lastFlush: now,
			ready: false,
		};
		aggregates.set(key, state);
		const inserted = insertIngressRequest(deps.db, {
			id: state.rowId,
			projectId: base.projectId,
			sourceId: base.sourceId,
			receivedAt: now,
			outcome: entry.outcome,
			httpStatus: entry.httpStatus,
			reason: entry.outcome === "unavailable" ? entry.reason : null,
			headersJson: null,
			contentType: cappedContentType,
			count: 1,
			aggregated: true,
		});
		guarded(
			entry,
			inserted.then(
				() => {
					state.ready = true;
				},
				(err: unknown) => {
					if (aggregates.get(key) === state) {
						aggregates.delete(key);
					}
					throw err;
				},
			),
		);
	};

	const recordAggregated = (entry: RequestLogEntry, now: number) => {
		const key = aggregateKey(base.sourceId, entry);
		const state = aggregates.get(key);
		if (!state || now - state.windowStart >= WINDOW_MS) {
			if (state && state.pending > 0) {
				flush(entry, state, now);
			}
			startWindow(entry, key, now);
			return;
		}
		state.pending++;
		if (now - state.lastFlush >= FLUSH_INTERVAL_MS) {
			flush(entry, state, now);
		}
	};

	const recordFull = (entry: RequestLogEntry) => {
		const capped = capHeaders(base.headers);
		guarded(
			entry,
			insertIngressRequest(deps.db, {
				id: newId("req", base.receivedAt),
				projectId: base.projectId,
				sourceId: base.sourceId,
				receivedAt: base.receivedAt,
				outcome: entry.outcome,
				httpStatus: entry.httpStatus,
				reason: entry.reason,
				eventId: entry.eventId,
				providerEventId: entry.providerEventId,
				headersJson: capped.headers,
				headersTruncated: capped.truncated,
				contentType: cappedContentType,
				sizeBytes: entry.sizeBytes,
				payloadSha256: entry.payloadSha256,
			}),
		);
	};

	return {
		record(entry) {
			const now = deps.now();
			if (shouldAggregate(entry, base.sourceId, now)) {
				recordAggregated(entry, now);
				return;
			}
			recordFull(entry);
		},
	};
}
