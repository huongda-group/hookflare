import { INGRESS_OUTCOMES, type IngressOutcome } from "@hookflare/shared";
import { useEffect, useState } from "react";
import { EventTimeFilter } from "@/components/EventTimeFilter";
import { FormField } from "@/components/FormField";
import { outcomeLabel } from "@/components/OutcomeBadge";
import { ResourcePicker } from "@/components/ResourcePicker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { RequestsSearch } from "@/lib/queries/requests";
import { cn } from "@/lib/utils";

export function RequestFilters({
	value,
	onApply,
}: {
	value: RequestsSearch & { project_id: string };
	onApply: (patch: Partial<RequestsSearch>) => void;
}) {
	const [eventId, setEventId] = useState(value.event_id ?? "");

	const [hint, setHint] = useState<string | null>(null);

	useEffect(() => {
		setEventId(value.event_id ?? "");
		setHint(null);
	}, [value.event_id]);

	const toggleOutcome = (o: IngressOutcome) => {
		const cur = new Set(value.outcome ?? []);
		if (cur.has(o)) cur.delete(o);
		else cur.add(o);
		onApply({ outcome: cur.size ? [...cur] : undefined });
	};

	const commit = () => {
		const v = eventId.trim();
		if (v && !v.startsWith("evt_")) {
			setHint("Event IDs start with evt_.");
			return;
		}
		setHint(null);
		onApply({ event_id: v || undefined });
	};

	return (
		<div className="space-y-3">
			<div className="flex flex-wrap items-end gap-3">
				<ResourcePicker
					kind="source"
					projectId={value.project_id}
					value={value.source_id}
					onChange={(source_id) => onApply({ source_id })}
					label="Source"
					allowAll
				/>
				<FormField className="min-w-52" htmlFor="f-event" label="Event ID">
					<Input
						id="f-event"
						placeholder="evt_…"
						value={eventId}
						onChange={(e) => setEventId(e.target.value)}
						onKeyDown={(e) => e.key === "Enter" && commit()}
					/>
					{hint ? (
						<p role="alert" className="text-xs text-destructive">
							{hint}
						</p>
					) : null}
				</FormField>
				<Button type="button" onClick={commit}>
					Apply filters
				</Button>
			</div>
			<fieldset className="flex flex-wrap gap-2" aria-label="Outcome">
				{INGRESS_OUTCOMES.map((o) => (
					<button
						key={o}
						type="button"
						aria-pressed={value.outcome?.includes(o) ?? false}
						className={cn(
							"rounded border px-2 py-0.5 text-xs",
							value.outcome?.includes(o)
								? "border-action bg-selected text-selected-foreground"
								: "border-border text-muted-foreground",
						)}
						onClick={() => toggleOutcome(o)}
					>
						{outcomeLabel(o)}
					</button>
				))}
			</fieldset>
			<div className="flex flex-wrap items-end gap-2">
				<EventTimeFilter
					from={value.from}
					to={value.to}
					onChange={(r) => onApply(r)}
				/>
			</div>
		</div>
	);
}
