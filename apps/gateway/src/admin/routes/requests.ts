import {
	type IngressRequest,
	type IngressRequestSummary,
	ingressRequestSearchQuery,
	projectScopeQuery,
} from "@hookflare/shared";
import { Hono } from "hono";
import type { AppBindings } from "../../app";
import {
	getIngressRequest,
	searchIngressRequests,
} from "../../core/db/ingress-requests";
import type { ingressRequests } from "../../core/db/schema";
import { requirePermission } from "../auth/permission";
import { decodeCursor, encodeCursor } from "../cursor";
import { badCursor, readQuery } from "../http";

type SummaryRow = Omit<
	typeof ingressRequests.$inferSelect,
	"headersJson" | "headersTruncated" | "payloadSha256"
>;

function toSummary(r: SummaryRow): IngressRequestSummary {
	return {
		id: r.id,
		project_id: r.projectId,
		source_id: r.sourceId,
		received_at: r.receivedAt,
		outcome: r.outcome,
		http_status: r.httpStatus,
		reason: r.reason,
		event_id: r.eventId,
		provider_event_id: r.providerEventId,
		content_type: r.contentType,
		size_bytes: r.sizeBytes,
		count: r.count,
		aggregated: r.aggregated,
	};
}

export function requestRoutes() {
	const routes = new Hono<AppBindings>();

	routes.get("/", requirePermission("events.read"), async (c) => {
		const q = readQuery(c, ingressRequestSearchQuery, ["outcome"]);
		if (!q.ok) return q.response;
		const after = decodeCursor(q.value.cursor);
		if (after === "invalid") return badCursor(c);
		const rows = await searchIngressRequests(c.var.deps.db, {
			projectId: q.value.project_id,
			sourceId: q.value.source_id,
			outcomes: q.value.outcome,
			eventId: q.value.event_id,
			from: q.value.from,
			to: q.value.to,
			after: after ?? undefined,
			limit: q.value.limit,
		});
		const page = rows.slice(0, q.value.limit);
		const last = page.at(-1);
		return c.json({
			data: page.map(toSummary),
			next_cursor:
				rows.length > q.value.limit && last
					? encodeCursor(last.receivedAt, last.id)
					: null,
		});
	});

	routes.get("/:id", requirePermission("events.read"), async (c) => {
		const q = readQuery(c, projectScopeQuery);
		if (!q.ok) return q.response;
		const row = await getIngressRequest(
			c.var.deps.db,
			c.req.param("id"),
			q.value.project_id,
		);
		if (!row) return c.json({ error: "not_found" }, 404);
		return c.json({
			...toSummary(row),
			headers: row.headersJson,
			headers_truncated: row.headersTruncated,
			payload_sha256: row.payloadSha256,
		} satisfies IngressRequest);
	});

	return routes;
}
