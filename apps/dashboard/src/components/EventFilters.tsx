import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { EventTimeFilter } from "@/components/EventTimeFilter";
import { ResourcePicker } from "@/components/ResourcePicker";
import { StatusFilter } from "@/components/StatusFilter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { EventsSearch } from "@/pages/EventsPage";

const CLEARED: Partial<EventsSearch> = {
	source_id: undefined,
	destination_id: undefined,
	status: undefined,
	http_status: undefined,
	provider_event_id: undefined,
	from: undefined,
	to: undefined,
};

const hasAnyFilter = (v: EventsSearch) =>
	Object.keys(CLEARED).some((k) => v[k as keyof EventsSearch] !== undefined);

export function EventFilters({
	value,
	onApply,
}: {
	value: EventsSearch;
	onApply: (patch: Partial<EventsSearch>) => void;
}) {
	const navigate = useNavigate();
	const appliedProvider = value.provider_event_id ?? "";
	const appliedHttp = value.http_status?.toString() ?? "";
	const [provider, setProvider] = useState(appliedProvider);
	const [httpText, setHttpText] = useState(appliedHttp);
	const [hint, setHint] = useState<string | null>(null);
	const [httpError, setHttpError] = useState<string | null>(null);

	useEffect(() => {
		setProvider(appliedProvider);
	}, [appliedProvider]);
	useEffect(() => {
		setHttpText(appliedHttp);
		setHttpError(null);
	}, [appliedHttp]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: clear the hint whenever the selected source changes
	useEffect(() => {
		setHint(null);
	}, [value.source_id]);

	const commitSearch = () => {
		const v = provider.trim();
		setHint(null);
		if (v.startsWith("evt_")) {
			void navigate({
				to: "/events/$eventId",
				params: { eventId: v },
				search: { project_id: value.project_id },
			});
			return;
		}
		if (v && !value.source_id) {
			setHint(
				"Choose a source (Source filter) to search by provider event ID.",
			);
			return;
		}
		onApply({ provider_event_id: v || undefined });
	};

	const blurSearch = () => {
		const v = provider.trim();
		if (v === appliedProvider || v.startsWith("evt_")) return;
		commitSearch();
	};

	const clearAll = () => {
		setProvider("");
		setHttpText("");
		setHint(null);
		setHttpError(null);
		onApply(CLEARED);
	};

	const commitHttp = () => {
		const raw = httpText.trim();
		if (!raw) {
			setHttpError(null);
			onApply({ http_status: undefined });
			return;
		}
		const n = Number(raw);
		if (!Number.isInteger(n) || n < 100 || n > 599) {
			setHttpError("HTTP status must be a whole number from 100 to 599.");
			return;
		}
		setHttpError(null);
		onApply({ http_status: n });
	};

	return (
		<div className="space-y-2">
			<div className="flex flex-wrap items-center gap-2">
				<Input
					aria-label="Search"
					className="min-w-52 flex-1"
					placeholder="evt_… or provider event ID"
					value={provider}
					onChange={(e) => setProvider(e.target.value)}
					onKeyDown={(e) => e.key === "Enter" && commitSearch()}
					onBlur={blurSearch}
				/>
				<ResourcePicker
					kind="source"
					projectId={value.project_id}
					value={value.source_id}
					onChange={(source_id) => {
						if (source_id) return onApply({ source_id });
						setProvider("");
						onApply({ source_id: undefined, provider_event_id: undefined });
					}}
					label="Source"
					allowAll
				/>
				<ResourcePicker
					kind="destination"
					projectId={value.project_id}
					value={value.destination_id}
					onChange={(destination_id) => onApply({ destination_id })}
					label="Destination"
					allowAll
				/>
				<StatusFilter
					value={value.status}
					onChange={(status) => onApply({ status })}
				/>
				<EventTimeFilter from={value.from} to={value.to} onChange={onApply} />
				<Input
					aria-label="HTTP status"
					type="number"
					className="w-24"
					placeholder="HTTP"
					value={httpText}
					onChange={(e) => setHttpText(e.target.value)}
					onKeyDown={(e) => e.key === "Enter" && commitHttp()}
					onBlur={() => httpText.trim() !== appliedHttp && commitHttp()}
					aria-invalid={httpError ? true : undefined}
					aria-describedby={httpError ? "f-http-error" : undefined}
				/>
				{hasAnyFilter(value) && (
					<Button type="button" variant="ghost" onClick={clearAll}>
						Clear filters
					</Button>
				)}
			</div>
			{httpError && (
				<p id="f-http-error" role="alert" className="text-sm text-failure">
					{httpError}
				</p>
			)}
			{hint && <p className="text-sm text-warning">{hint}</p>}
		</div>
	);
}
