import { INGRESS_OUTCOMES } from "@hookflare/shared";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { OutcomeBadge } from "@/components/OutcomeBadge";

it.each(INGRESS_OUTCOMES)("renders a labelled badge for %s", (outcome) => {
	render(<OutcomeBadge outcome={outcome} />);
	const badge = screen.getByText(outcome.replaceAll("_", " "));
	expect(badge).toHaveAttribute("data-outcome", outcome);
});
