import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { EventTimeFilter } from "@/components/EventTimeFilter";

const NOW = 1_000_000_000_000;
const now = () => NOW;

describe("EventTimeFilter", () => {
	it("applies a preset immediately and labels the trigger", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const { rerender } = render(
			<EventTimeFilter onChange={onChange} now={now} />,
		);
		await user.click(screen.getByRole("button", { name: "Any time" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Last 24h" }));
		expect(onChange).toHaveBeenLastCalledWith({
			from: NOW - 86_400_000,
			to: undefined,
		});
		rerender(
			<EventTimeFilter from={NOW - 86_400_000} onChange={onChange} now={now} />,
		);
		expect(
			screen.getByRole("button", { name: "Last 24h" }),
		).toBeInTheDocument();
	});

	it("switches from an active preset to a custom range", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const { rerender } = render(
			<EventTimeFilter onChange={onChange} now={now} />,
		);
		await user.click(screen.getByRole("button", { name: "Any time" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Last 24h" }));
		rerender(
			<EventTimeFilter from={NOW - 86_400_000} onChange={onChange} now={now} />,
		);
		await user.click(screen.getByRole("button", { name: "Last 24h" }));
		await user.click(
			screen.getByRole("menuitemradio", { name: "Custom range…" }),
		);
		expect(screen.getByRole("button", { name: "Custom" })).toBeInTheDocument();
		expect(screen.getByLabelText("From")).toBeInTheDocument();
		expect(onChange).toHaveBeenCalledTimes(1);
	});

	it("clears to any time", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<EventTimeFilter from={1} onChange={onChange} now={now} />);
		await user.click(screen.getByRole("button", { name: "Custom" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Any time" }));
		expect(onChange).toHaveBeenLastCalledWith({
			from: undefined,
			to: undefined,
		});
	});

	it("shows Custom with prefilled inputs when loaded with a range", () => {
		render(
			<EventTimeFilter
				from={Date.UTC(2026, 9, 16, 3)}
				to={Date.UTC(2026, 9, 16, 5)}
				onChange={vi.fn()}
				now={now}
			/>,
		);
		expect(screen.getByRole("button", { name: "Custom" })).toBeInTheDocument();
		expect(screen.getByLabelText("From")).toHaveValue("2026-10-16T10:00");
		expect(screen.getByLabelText("To")).toHaveValue("2026-10-16T12:00");
	});

	it("applies a custom range only on Apply range, allowing an open end", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<EventTimeFilter onChange={onChange} now={now} />);
		await user.click(screen.getByRole("button", { name: "Any time" }));
		await user.click(
			screen.getByRole("menuitemradio", { name: "Custom range…" }),
		);
		expect(onChange).not.toHaveBeenCalled();
		fireEvent.change(screen.getByLabelText("From"), {
			target: { value: "2026-10-16T10:00" },
		});
		await user.click(screen.getByRole("button", { name: "Apply range" }));
		expect(onChange).toHaveBeenLastCalledWith({
			from: Date.UTC(2026, 9, 16, 3),
			to: undefined,
		});
	});

	it("applies an edited closed custom range", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(
			<EventTimeFilter
				from={Date.UTC(2026, 9, 16, 3)}
				onChange={onChange}
				now={now}
			/>,
		);
		fireEvent.change(screen.getByLabelText("To"), {
			target: { value: "2026-10-16T12:00" },
		});
		await user.click(screen.getByRole("button", { name: "Apply range" }));
		expect(onChange).toHaveBeenLastCalledWith({
			from: Date.UTC(2026, 9, 16, 3),
			to: Date.UTC(2026, 9, 16, 5),
		});
	});

	it("returns to Any time when the parent clears the range", () => {
		const onChange = vi.fn();
		const { rerender } = render(
			<EventTimeFilter from={1} onChange={onChange} now={now} />,
		);
		rerender(<EventTimeFilter onChange={onChange} now={now} />);
		expect(
			screen.getByRole("button", { name: "Any time" }),
		).toBeInTheDocument();
		expect(screen.queryByLabelText("From")).toBeNull();
	});

	it("shows Custom when a range appears after mount", () => {
		const onChange = vi.fn();
		const { rerender } = render(
			<EventTimeFilter onChange={onChange} now={now} />,
		);
		rerender(<EventTimeFilter from={1} onChange={onChange} now={now} />);
		expect(screen.getByRole("button", { name: "Custom" })).toBeInTheDocument();
	});

	it("drops a preset label when the range no longer matches it", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const { rerender } = render(
			<EventTimeFilter onChange={onChange} now={now} />,
		);
		await user.click(screen.getByRole("button", { name: "Any time" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Last 7d" }));
		rerender(
			<EventTimeFilter
				from={NOW - 604_800_000}
				onChange={onChange}
				now={now}
			/>,
		);
		expect(screen.getByRole("button", { name: "Last 7d" })).toBeInTheDocument();
		rerender(
			<EventTimeFilter from={NOW - 3_600_000} onChange={onChange} now={now} />,
		);
		expect(screen.getByRole("button", { name: "Custom" })).toBeInTheDocument();
	});

	it("returns to Any time after applying an empty custom range", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<EventTimeFilter onChange={onChange} now={now} />);
		await user.click(screen.getByRole("button", { name: "Any time" }));
		await user.click(
			screen.getByRole("menuitemradio", { name: "Custom range…" }),
		);
		await user.click(screen.getByRole("button", { name: "Apply range" }));
		expect(onChange).toHaveBeenLastCalledWith({
			from: undefined,
			to: undefined,
		});
		expect(
			screen.getByRole("button", { name: "Any time" }),
		).toBeInTheDocument();
	});

	it("places the custom range on its own row after the toolbar", () => {
		render(<EventTimeFilter from={1} onChange={vi.fn()} now={now} />);
		expect(
			screen.getByRole("group", { name: "Custom time range" }),
		).toHaveClass("order-last", "basis-full");
	});

	it("uses the real clock by default", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<EventTimeFilter onChange={onChange} />);
		await user.click(screen.getByRole("button", { name: "Any time" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Last 1h" }));
		expect(onChange.mock.calls[0][0].from).toBeGreaterThan(NOW);
	});
});
