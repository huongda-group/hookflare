import { QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { EventFilters } from "@/components/EventFilters";
import type { EventsSearch } from "@/pages/EventsPage";
import { createQueryClient } from "@/router";
import { destination, source } from "../helpers/fixtures";
import { apiUrl, server } from "../helpers/server";

function Harness({
	initial,
	onApply,
}: {
	initial: EventsSearch;
	onApply: (patch: Partial<EventsSearch>) => void;
}) {
	const [value, setValue] = useState<EventsSearch>(initial);
	return (
		<EventFilters
			value={value}
			onApply={(patch) => {
				onApply(patch);
				setValue((v) => ({ ...v, ...patch }));
			}}
		/>
	);
}

async function renderFilters(initial: Partial<EventsSearch> = {}) {
	const onApply = vi.fn();
	const qc = createQueryClient();
	const rootRoute = createRootRoute({
		component: () => (
			<QueryClientProvider client={qc}>
				<Harness
					initial={{ project_id: "prj_1", ...initial } as EventsSearch}
					onApply={onApply}
				/>
			</QueryClientProvider>
		),
	});
	const detailRoute = createRoute({
		getParentRoute: () => rootRoute,
		path: "/events/$eventId",
	});
	const router = createRouter({
		routeTree: rootRoute.addChildren([detailRoute]),
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	await router.load();
	const user = userEvent.setup();
	render(<RouterProvider router={router} />);
	await screen.findByLabelText("HTTP status");
	return { user, onApply, router };
}

const ALL_CLEARED = {
	source_id: undefined,
	destination_id: undefined,
	status: undefined,
	http_status: undefined,
	provider_event_id: undefined,
	from: undefined,
	to: undefined,
};

describe("EventFilters", () => {
	it("rejects an out-of-range HTTP status inline, then applies a valid one on Enter", async () => {
		const { user, onApply } = await renderFilters();
		const httpInput = screen.getByLabelText("HTTP status");
		await user.type(httpInput, "700{Enter}");
		const error = await screen.findByRole("alert");
		expect(error).toHaveTextContent(
			"HTTP status must be a whole number from 100 to 599.",
		);
		expect(httpInput).toHaveAttribute("aria-invalid", "true");
		expect(httpInput).toHaveAttribute("aria-describedby", "f-http-error");
		expect(onApply).not.toHaveBeenCalled();

		await user.clear(httpInput);
		await user.type(httpInput, "503{Enter}");
		expect(onApply).toHaveBeenLastCalledWith({ http_status: 503 });
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(httpInput).not.toHaveAttribute("aria-invalid");
	});

	it("applies the HTTP status once when Enter is followed by blur", async () => {
		const { user, onApply } = await renderFilters();
		await user.type(screen.getByLabelText("HTTP status"), "503{Enter}");
		await user.tab();
		expect(onApply).toHaveBeenCalledTimes(1);
	});

	it("shows the HTTP error on blur for an invalid value", async () => {
		const { user, onApply } = await renderFilters();
		await user.type(screen.getByLabelText("HTTP status"), "99");
		await user.tab();
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"HTTP status must be a whole number from 100 to 599.",
		);
		expect(onApply).not.toHaveBeenCalled();
	});

	it("removes the HTTP status filter when the field is emptied", async () => {
		const { user, onApply } = await renderFilters({ http_status: 503 });
		await user.clear(screen.getByLabelText("HTTP status"));
		await user.tab();
		expect(onApply).toHaveBeenLastCalledWith({ http_status: undefined });
	});

	it("applies a provider ID on blur when a source is selected", async () => {
		const { user, onApply } = await renderFilters({ source_id: "src_1" });
		await user.type(screen.getByLabelText("Search"), "pi_9");
		await user.tab();
		expect(onApply).toHaveBeenLastCalledWith({ provider_event_id: "pi_9" });
	});

	it("does not apply an unchanged search on blur", async () => {
		const { user, onApply } = await renderFilters();
		await user.click(screen.getByLabelText("Search"));
		await user.tab();
		expect(onApply).not.toHaveBeenCalled();
	});

	it("removes the provider ID filter when the search is emptied", async () => {
		const { user, onApply } = await renderFilters({
			source_id: "src_1",
			provider_event_id: "pi_1",
		});
		await user.clear(screen.getByLabelText("Search"));
		await user.keyboard("{Enter}");
		expect(onApply).toHaveBeenLastCalledWith({ provider_event_id: undefined });
	});

	it("opens an evt_ ID directly", async () => {
		const { user, router, onApply } = await renderFilters();
		await user.type(screen.getByLabelText("Search"), "evt_123{Enter}");
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/events/evt_123"),
		);
		expect(onApply).not.toHaveBeenCalled();
	});

	it("does not open an evt_ ID on blur", async () => {
		const { user, router, onApply } = await renderFilters();
		await user.type(screen.getByLabelText("Search"), "evt_");
		await user.tab();
		expect(router.state.location.pathname).toBe("/");
		expect(onApply).not.toHaveBeenCalled();
	});

	it("resets unapplied drafts and messages on Clear filters", async () => {
		const { user } = await renderFilters({ status: ["dead"] });
		await user.type(screen.getByLabelText("Search"), "pi_1");
		await user.type(screen.getByLabelText("HTTP status"), "42");
		await user.tab();
		expect(await screen.findByRole("alert")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Clear filters" }));
		expect(screen.getByLabelText("Search")).toHaveValue("");
		expect(screen.getByLabelText("HTTP status")).toHaveValue(null);
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(
			screen.queryByText(
				"Choose a source (Source filter) to search by provider event ID.",
			),
		).not.toBeInTheDocument();
	});

	it("asks for a source before a provider ID search", async () => {
		const { user, onApply } = await renderFilters();
		await user.type(screen.getByLabelText("Search"), "pi_1{Enter}");
		expect(
			screen.getByText(
				"Choose a source (Source filter) to search by provider event ID.",
			),
		).toBeInTheDocument();
		expect(onApply).not.toHaveBeenCalled();
	});

	it("applies a status from the status menu", async () => {
		const { user, onApply } = await renderFilters();
		await user.click(screen.getByRole("button", { name: "Status" }));
		await user.click(screen.getByRole("menuitemcheckbox", { name: "dead" }));
		expect(onApply).toHaveBeenLastCalledWith({ status: ["dead"] });
	});

	it("applies a time preset from the time menu", async () => {
		const { user, onApply } = await renderFilters();
		await user.click(screen.getByRole("button", { name: "Any time" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Last 1h" }));
		expect(onApply).toHaveBeenLastCalledWith({
			from: expect.any(Number),
			to: undefined,
		});
	});

	it("hides Clear filters while no filter is set", async () => {
		await renderFilters();
		expect(
			screen.queryByRole("button", { name: "Clear filters" }),
		).not.toBeInTheDocument();
	});

	it("clears every filter and resets the time trigger", async () => {
		const { user, onApply } = await renderFilters({
			http_status: 503,
			from: Date.UTC(2026, 9, 16, 3),
		});
		expect(screen.getByRole("button", { name: "Custom" })).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Clear filters" }));
		expect(onApply).toHaveBeenLastCalledWith(ALL_CLEARED);
		expect(
			screen.getByRole("button", { name: "Any time" }),
		).toBeInTheDocument();
		expect(screen.getByLabelText("HTTP status")).toHaveValue(null);
		expect(
			screen.queryByRole("button", { name: "Clear filters" }),
		).not.toBeInTheDocument();
	});

	it("commits source and destination selections immediately", async () => {
		server.use(
			http.get(apiUrl("/sources"), () =>
				HttpResponse.json({ data: [source()], next_cursor: null }),
			),
			http.get(apiUrl("/destinations"), () =>
				HttpResponse.json({ data: [destination()], next_cursor: null }),
			),
		);
		const { user, onApply } = await renderFilters();
		await user.click(screen.getByRole("combobox", { name: "Source" }));
		await user.click(await screen.findByRole("option", { name: "Stripe" }));
		expect(onApply).toHaveBeenLastCalledWith({ source_id: "src_1" });
		await user.click(screen.getByRole("combobox", { name: "Destination" }));
		await user.click(
			await screen.findByRole("option", { name: "Billing API" }),
		);
		expect(onApply).toHaveBeenLastCalledWith({ destination_id: "dst_1" });
	});

	it("drops the provider event ID when the source filter is cleared", async () => {
		server.use(
			http.get(apiUrl("/sources"), () =>
				HttpResponse.json({ data: [source()], next_cursor: null }),
			),
		);
		const { user, onApply } = await renderFilters({
			source_id: "src_1",
			provider_event_id: "evt_42",
		});
		expect(screen.getByLabelText("Search")).toHaveValue("evt_42");
		await user.click(screen.getByRole("combobox", { name: "Source" }));
		await user.click(
			await screen.findByRole("option", { name: "All sources" }),
		);
		expect(onApply).toHaveBeenLastCalledWith({
			source_id: undefined,
			provider_event_id: undefined,
		});
		expect(screen.getByLabelText("Search")).toHaveValue("");
	});
});
