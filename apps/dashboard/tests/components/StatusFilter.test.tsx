import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { StatusFilter } from "@/components/StatusFilter";

describe("StatusFilter", () => {
	it("shows the selected count on the trigger", () => {
		render(<StatusFilter value={["dead", "retrying"]} onChange={vi.fn()} />);
		expect(
			screen.getByRole("button", { name: "Status · 2" }),
		).toBeInTheDocument();
	});

	it("toggles a status on and off and keeps the menu open", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const { rerender } = render(<StatusFilter onChange={onChange} />);
		await user.click(screen.getByRole("button", { name: "Status" }));
		await user.click(screen.getByRole("menuitemcheckbox", { name: "dead" }));
		expect(onChange).toHaveBeenLastCalledWith(["dead"]);
		rerender(<StatusFilter value={["dead"]} onChange={onChange} />);
		const dead = screen.getByRole("menuitemcheckbox", { name: "dead" });
		expect(dead).toHaveAttribute("aria-checked", "true");
		await user.click(dead);
		expect(onChange).toHaveBeenLastCalledWith(undefined);
		expect(
			screen.getByText(
				"Matches any delivery in the event's history, which can differ from the latest summary.",
			),
		).toBeInTheDocument();
	});
});
