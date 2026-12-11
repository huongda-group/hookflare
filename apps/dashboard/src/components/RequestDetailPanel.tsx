import type { IngressRequest } from "@hookflare/shared";
import { Link } from "@tanstack/react-router";
import { IdText } from "@/components/IdText";
import { OutcomeBadge } from "@/components/OutcomeBadge";
import { TimeText } from "@/components/TimeText";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { ApiError } from "@/lib/api";
import { useEvent } from "@/lib/queries/events";
import { useRequest } from "@/lib/queries/requests";

export function RequestDetailPanel({
	requestId,
	projectId,
	onClose,
}: {
	requestId: string;
	projectId: string;
	onClose: () => void;
}) {
	const query = useRequest(requestId, projectId);
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent className="top-0 right-0 left-auto h-dvh max-h-dvh translate-x-0 translate-y-0 rounded-none sm:max-w-xl">
				<DialogHeader>
					<DialogTitle>Request details</DialogTitle>
					<DialogDescription>{requestId}</DialogDescription>
				</DialogHeader>
				{query.isPending ? (
					<p role="status">Loading…</p>
				) : query.data ? (
					<RequestBody request={query.data} projectId={projectId} />
				) : (
					<p role="alert" className="text-sm text-failure">
						Could not load this request.
					</p>
				)}
			</DialogContent>
		</Dialog>
	);
}

function RequestBody({
	request,
	projectId,
}: {
	request: IngressRequest;
	projectId: string;
}) {
	const headers = Object.entries(request.headers ?? {});
	return (
		<div className="space-y-4 text-sm">
			<div className="flex flex-wrap items-center gap-2">
				<OutcomeBadge outcome={request.outcome} />
				<span>HTTP {request.http_status}</span>
				{request.reason ? (
					<span className="text-muted-foreground">{request.reason}</span>
				) : null}
				<TimeText ms={request.received_at} />
			</div>
			<section aria-label="Event" className="space-y-1">
				<h3 className="font-medium">Event</h3>
				{request.event_id ? (
					<EventLink eventId={request.event_id} projectId={projectId} />
				) : (
					<p className="text-muted-foreground">—</p>
				)}
			</section>
			<section aria-label="Payload hash" className="space-y-1">
				<h3 className="font-medium">SHA-256</h3>
				{request.payload_sha256 ? (
					<IdText id={request.payload_sha256} />
				) : (
					<p className="text-muted-foreground">—</p>
				)}
			</section>
			<section aria-label="Headers" className="space-y-1">
				<h3 className="font-medium">Headers</h3>
				{request.headers_truncated ? (
					<p className="text-xs text-warning">
						Some headers were dropped (8 KB limit)
					</p>
				) : null}
				{headers.length === 0 ? (
					<p className="text-muted-foreground">No headers stored.</p>
				) : (
					<dl className="space-y-1 font-mono text-xs">
						{headers.map(([name, value]) => (
							<div key={name} className="break-all">
								<dt className="inline font-semibold">{name}:</dt>{" "}
								<dd className="inline">{value}</dd>
							</div>
						))}
					</dl>
				)}
			</section>
		</div>
	);
}

function EventLink({
	eventId,
	projectId,
}: {
	eventId: string;
	projectId: string;
}) {
	const event = useEvent(eventId, projectId);
	if (event.error instanceof ApiError && event.error.status === 404)
		return (
			<p className="text-muted-foreground">Event no longer in hot storage</p>
		);
	return (
		<Link
			to="/events/$eventId"
			params={{ eventId }}
			search={{ project_id: projectId }}
			className="font-mono text-xs text-action underline underline-offset-2"
		>
			{eventId}
		</Link>
	);
}
