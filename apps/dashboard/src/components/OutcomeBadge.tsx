import type { IngressOutcome } from "@hookflare/shared";
import { Badge } from "@/components/ui/badge";

const VARIANT: Record<
	IngressOutcome,
	"success" | "info" | "warning" | "failure"
> = {
	accepted: "success",
	duplicate: "info",
	unauthorized: "failure",
	payload_too_large: "warning",
	invalid_request: "warning",
	rate_limited: "warning",
	unavailable: "failure",
};

export function outcomeLabel(outcome: IngressOutcome) {
	return outcome.replaceAll("_", " ");
}

export function OutcomeBadge({ outcome }: { outcome: IngressOutcome }) {
	return (
		<Badge variant={VARIANT[outcome]} data-outcome={outcome}>
			{outcomeLabel(outcome)}
		</Badge>
	);
}
