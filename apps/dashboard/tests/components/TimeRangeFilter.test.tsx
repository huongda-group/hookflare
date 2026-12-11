import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TimeRangeFilter } from "@/components/TimeRangeFilter";

describe("TimeRangeFilter", () => {
	it("reports a typed From and To on blur, keeping the other end", () => {
		const onChange = vi.fn();
		render(
			<TimeRangeFilter
				from={Date.UTC(2026, 9, 16, 3)}
				to={Date.UTC(2026, 9, 16, 5)}
				onChange={onChange}
			/>,
		);
		const from = screen.getByLabelText("From");
		fireEvent.change(from, { target: { value: "2026-10-16T09:00" } });
		fireEvent.blur(from);
		expect(onChange).toHaveBeenLastCalledWith({
			from: Date.UTC(2026, 9, 16, 2),
			to: Date.UTC(2026, 9, 16, 5),
		});
		const to = screen.getByLabelText("To");
		fireEvent.change(to, { target: { value: "" } });
		fireEvent.blur(to);
		expect(onChange).toHaveBeenLastCalledWith({
			from: Date.UTC(2026, 9, 16, 3),
			to: undefined,
		});
	});
});
