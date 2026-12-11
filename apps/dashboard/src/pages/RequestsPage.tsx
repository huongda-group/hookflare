import type { IngressRequestSummary } from "@hookflare/shared";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { CursorTable } from "@/components/CursorTable";
import { OutcomeBadge } from "@/components/OutcomeBadge";
import { RequestDetailPanel } from "@/components/RequestDetailPanel";
import { RequestFilters } from "@/components/RequestFilters";
import { ResourceLabel } from "@/components/ResourceLabel";
import { TimeText } from "@/components/TimeText";
import { Button } from "@/components/ui/button";
import { type RequestsSearch, useRequestsPage } from "@/lib/queries/requests";
import { formatBytes } from "@/lib/time";

const CLEARED: Partial<RequestsSearch> = {
	source_id: undefined,
	outcome: undefined,
	event_id: undefined,
	from: undefined,
	to: undefined,
};

export function RequestsPage({
	projectId,
	search,
	setSearch,
}: {
	projectId: string;
	search: RequestsSearch;
	setSearch: (s: Partial<RequestsSearch>) => void;
}) {
	const [pick, setPick] = useState<{ projectId: string; id: string } | null>(
		null,
	);
	const selected = pick?.projectId === projectId ? pick.id : null;
	const filters = { ...search, project_id: projectId };
	const query = useRequestsPage(filters);
	return (
		<div className="space-y-4">
			<h1 className="text-xl font-semibold">Requests</h1>
			<RequestFilters value={filters} onApply={(patch) => setSearch(patch)} />
			<CursorTable<IngressRequestSummary>
				query={query}
				rowKey={(r) => r.id}
				empty="No requests match these filters. Requests to unknown or disabled sources are not recorded."
				emptyAction={
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => setSearch(CLEARED)}
					>
						Clear filters
					</Button>
				}
				onRowClick={(r) => setPick({ projectId, id: r.id })}
				columns={[
					{ header: "Received", cell: (r) => <TimeText ms={r.received_at} /> },
					{
						header: "Source",
						cell: (r) => (
							<ResourceLabel
								kind="source"
								id={r.source_id}
								projectId={r.project_id}
							/>
						),
					},
					{
						header: "Outcome",
						cell: (r) => <OutcomeBadge outcome={r.outcome} />,
					},
					{ header: "HTTP", cell: (r) => r.http_status },
					{ header: "Reason", cell: (r) => r.reason ?? "—" },
					{
						header: "Event",
						cell: (r) =>
							r.event_id ? (
								<Link
									to="/events/$eventId"
									params={{ eventId: r.event_id }}
									search={{ project_id: projectId }}
									onClick={(e) => e.stopPropagation()}
									className="font-mono text-xs text-action underline underline-offset-2"
								>
									{r.event_id}
								</Link>
							) : (
								"—"
							),
					},
					{
						header: "Provider ID",
						cell: (r) => (
							<span className="font-mono text-xs">
								{r.provider_event_id ?? "—"}
							</span>
						),
					},
					{
						header: "Size",
						cell: (r) =>
							r.size_bytes === null ? "—" : formatBytes(r.size_bytes),
					},
					{
						header: "Count",
						cell: (r) => (r.aggregated ? `≥ ${r.count}` : ""),
					},
				]}
			/>
			{selected ? (
				<RequestDetailPanel
					requestId={selected}
					projectId={projectId}
					onClose={() => setPick(null)}
				/>
			) : null}
		</div>
	);
}
