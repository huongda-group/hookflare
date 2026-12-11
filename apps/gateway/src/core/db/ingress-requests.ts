import type { IngressOutcome } from "@hookflare/shared";
import {
	and,
	desc,
	eq,
	getTableColumns,
	gte,
	inArray,
	lt,
	lte,
	or,
	sql,
} from "drizzle-orm";
import type { Db } from "../../deps";
import { ingressRequests } from "./schema";

export type NewIngressRequest = typeof ingressRequests.$inferInsert;

export type IngressRequestFilter = {
	projectId?: string;
	sourceId?: string;
	outcomes?: IngressOutcome[];
	eventId?: string;
	from?: number;
	to?: number;
	after?: { at: number; id: string };
	limit: number;
};

export async function insertIngressRequest(
	db: Db,
	row: NewIngressRequest,
): Promise<void> {
	await db.insert(ingressRequests).values(row);
}

export async function addIngressRequestCount(
	db: Db,
	id: string,
	delta: number,
): Promise<void> {
	await db
		.update(ingressRequests)
		.set({ count: sql`${ingressRequests.count} + ${delta}` })
		.where(eq(ingressRequests.id, id));
}

export async function searchIngressRequests(db: Db, f: IngressRequestFilter) {
	const { headersJson: _headers, ...columns } =
		getTableColumns(ingressRequests);
	return db
		.select(columns)
		.from(ingressRequests)
		.where(
			and(
				f.projectId ? eq(ingressRequests.projectId, f.projectId) : undefined,
				f.sourceId ? eq(ingressRequests.sourceId, f.sourceId) : undefined,
				f.outcomes?.length
					? inArray(ingressRequests.outcome, f.outcomes)
					: undefined,
				f.eventId ? eq(ingressRequests.eventId, f.eventId) : undefined,
				f.from !== undefined
					? gte(ingressRequests.receivedAt, f.from)
					: undefined,
				f.to !== undefined ? lte(ingressRequests.receivedAt, f.to) : undefined,
				f.after
					? or(
							lt(ingressRequests.receivedAt, f.after.at),
							and(
								eq(ingressRequests.receivedAt, f.after.at),
								lt(ingressRequests.id, f.after.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(desc(ingressRequests.receivedAt), desc(ingressRequests.id))
		.limit(f.limit + 1)
		.all();
}

export async function getIngressRequest(
	db: Db,
	id: string,
	projectId?: string,
) {
	const row = await db
		.select()
		.from(ingressRequests)
		.where(
			and(
				eq(ingressRequests.id, id),
				projectId ? eq(ingressRequests.projectId, projectId) : undefined,
			),
		)
		.get();
	return row ?? null;
}

export async function countEventRequests(
	db: Db,
	eventId: string,
): Promise<number> {
	return db.$count(
		ingressRequests,
		and(
			eq(ingressRequests.eventId, eventId),
			inArray(ingressRequests.outcome, ["accepted", "duplicate"]),
		),
	);
}

export async function purgeExpiredIngressRequests(
	db: Db,
	cutoff: number,
	chunk = 1000,
	maxChunks = 10,
): Promise<number> {
	let total = 0;
	for (let i = 0; i < maxChunks; i++) {
		const expired = db
			.select({ id: ingressRequests.id })
			.from(ingressRequests)
			.where(lt(ingressRequests.receivedAt, cutoff))
			.limit(chunk);
		const removed = await db
			.delete(ingressRequests)
			.where(inArray(ingressRequests.id, expired))
			.returning({ id: ingressRequests.id });
		const deleted = removed.length;
		total += deleted;
		if (deleted < chunk) {
			break;
		}
	}
	return total;
}
