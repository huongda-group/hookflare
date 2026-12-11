import { screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { ingressRequest, project, source } from "../helpers/fixtures";
import { chooseProject, renderApp } from "../helpers/render";
import { apiUrl, server } from "../helpers/server";

function listOf(...rows: ReturnType<typeof ingressRequest>[]) {
	return http.get(apiUrl("/requests"), () =>
		HttpResponse.json({ data: rows, next_cursor: null }),
	);
}

describe("Requests", () => {
	it("lists requests with the aggregated count and event link", async () => {
		server.use(
			listOf(
				ingressRequest(),
				ingressRequest({
					id: "req_2",
					outcome: "rate_limited",
					http_status: 429,
					event_id: null,
					provider_event_id: null,
					size_bytes: null,
					aggregated: true,
					count: 37,
					reason: null,
				}),
				ingressRequest({
					id: "req_3",
					outcome: "unauthorized",
					http_status: 401,
					event_id: null,
					reason: "mismatch",
				}),
			),
		);
		renderApp("/requests?project_id=prj_1");
		expect(await screen.findByText("≥ 37")).toBeInTheDocument();
		expect(
			screen.getAllByRole("columnheader").map((h) => h.textContent),
		).toEqual([
			"Received",
			"Source",
			"Outcome",
			"HTTP",
			"Reason",
			"Event",
			"Provider ID",
			"Size",
			"Count",
		]);
		expect(screen.getByRole("link", { name: "evt_1" })).toHaveAttribute(
			"href",
			"/events/evt_1?project_id=prj_1",
		);
		expect(screen.getByText("mismatch")).toBeInTheDocument();
	});

	it("round-trips outcome filters through the URL and API", async () => {
		const seen: URLSearchParams[] = [];
		server.use(
			http.get(apiUrl("/requests"), ({ request }) => {
				seen.push(new URL(request.url).searchParams);
				return HttpResponse.json({ data: [], next_cursor: null });
			}),
		);
		const { user, router } = renderApp("/requests?project_id=prj_1");
		await user.click(await screen.findByRole("button", { name: "duplicate" }));
		await user.click(screen.getByRole("button", { name: "unauthorized" }));
		await waitFor(() =>
			expect(router.state.location.search).toMatchObject({
				outcome: ["duplicate", "unauthorized"],
			}),
		);
		await waitFor(() =>
			expect(seen.at(-1)?.getAll("outcome")).toEqual([
				"duplicate",
				"unauthorized",
			]),
		);
		await user.click(screen.getByRole("button", { name: "duplicate" }));
		await waitFor(() =>
			expect(router.state.location.search.outcome).toEqual(["unauthorized"]),
		);
		await user.click(screen.getByRole("button", { name: "unauthorized" }));
		await waitFor(() =>
			expect(router.state.location.search.outcome).toBeUndefined(),
		);
	});

	it("applies the event ID filter and syncs it back from the URL", async () => {
		const { user, router } = renderApp("/requests?project_id=prj_1");
		const input = await screen.findByLabelText("Event ID");
		await user.type(input, "evt_9{Enter}");
		await waitFor(() =>
			expect(router.state.location.search.event_id).toBe("evt_9"),
		);
		await user.clear(input);
		await user.click(screen.getByRole("button", { name: "Apply filters" }));
		await waitFor(() =>
			expect(router.state.location.search.event_id).toBeUndefined(),
		);
		await router.navigate({
			to: "/requests",
			search: { project_id: "prj_1", event_id: "evt_3" },
		});
		await waitFor(() => expect(input).toHaveValue("evt_3"));
	});

	it("shows a hint instead of sending an event ID without the evt_ prefix", async () => {
		const seen: URLSearchParams[] = [];
		server.use(
			http.get(apiUrl("/requests"), ({ request }) => {
				seen.push(new URL(request.url).searchParams);
				return HttpResponse.json({ data: [], next_cursor: null });
			}),
		);
		const { user, router } = renderApp("/requests?project_id=prj_1");
		const input = await screen.findByLabelText("Event ID");
		await user.type(input, "abc{Enter}");
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Event IDs start with evt_.",
		);
		expect(router.state.location.search.event_id).toBeUndefined();
		expect(seen.every((p) => !p.has("event_id"))).toBe(true);
		await user.clear(input);
		await user.type(input, "evt_2{Enter}");
		await waitFor(() =>
			expect(router.state.location.search.event_id).toBe("evt_2"),
		);
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("applies a source and a time preset", async () => {
		const seen: URLSearchParams[] = [];
		server.use(
			http.get(apiUrl("/sources"), () =>
				HttpResponse.json({
					data: [source({ id: "src_1", name: "Stripe" })],
					next_cursor: null,
				}),
			),
			http.get(apiUrl("/requests"), ({ request }) => {
				seen.push(new URL(request.url).searchParams);
				return HttpResponse.json({ data: [], next_cursor: null });
			}),
		);
		const { user, router } = renderApp("/requests?project_id=prj_1");
		await user.click(await screen.findByRole("button", { name: "Any time" }));
		await user.click(
			await screen.findByRole("menuitemradio", { name: "Last 24h" }),
		);
		await waitFor(() =>
			expect(router.state.location.search.from).toBeTypeOf("number"),
		);
		await user.click(await screen.findByLabelText("Source"));
		await user.click(await screen.findByRole("option", { name: /Stripe/ }));
		await waitFor(() =>
			expect(router.state.location.search.source_id).toBe("src_1"),
		);
		await waitFor(() => expect(seen.at(-1)?.get("source_id")).toBe("src_1"));
	});

	it("keeps deep-link filters when stamping the active project", async () => {
		const { router } = renderApp("/requests?event_id=evt_1&source_id=src_1");
		await waitFor(() =>
			expect(router.state.location.search).toMatchObject({
				project_id: "prj_1",
				event_id: "evt_1",
				source_id: "src_1",
			}),
		);
	});

	it("clears the source and outcome filters when the project changes", async () => {
		const seen: URLSearchParams[] = [];
		server.use(
			http.get(apiUrl("/projects"), () =>
				HttpResponse.json({
					data: [
						project({ id: "prj_1", name: "Payments" }),
						project({ id: "prj_2", name: "Ledger" }),
					],
					next_cursor: null,
				}),
			),
			http.get(apiUrl("/requests"), ({ request }) => {
				seen.push(new URL(request.url).searchParams);
				return HttpResponse.json({ data: [], next_cursor: null });
			}),
		);
		const { user, router } = renderApp(
			"/requests?project_id=prj_1&source_id=src_1&outcome=%5B%22duplicate%22%5D&event_id=evt_1",
		);
		await chooseProject(user, "Ledger");
		await waitFor(() =>
			expect(seen.map((p) => Object.fromEntries(p))).toContainEqual({
				project_id: "prj_2",
				outcome: "duplicate",
				limit: "50",
			}),
		);
		expect(router.state.location.search.source_id).toBeUndefined();
		expect(router.state.location.search.event_id).toBeUndefined();
	});

	it("shows the empty state and clears filters from it", async () => {
		const { user, router } = renderApp(
			"/requests?project_id=prj_1&source_id=src_1&event_id=evt_1",
		);
		expect(
			await screen.findByText(
				"No requests match these filters. Requests to unknown or disabled sources are not recorded.",
			),
		).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Clear filters" }));
		await waitFor(() =>
			expect(router.state.location.search).toEqual({ project_id: "prj_1" }),
		);
	});

	it("opens and closes the detail panel from a row", async () => {
		server.use(
			listOf(ingressRequest()),
			http.get(apiUrl("/requests/req_1"), () =>
				HttpResponse.json(ingressRequest()),
			),
		);
		const { user } = renderApp("/requests?project_id=prj_1");
		await user.click(await screen.findByText("pi_123"));
		const dialog = await screen.findByRole("dialog");
		expect(
			await within(dialog).findByText("content-type:"),
		).toBeInTheDocument();
		await user.keyboard("{Escape}");
		await waitFor(() =>
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
		);
	});

	it("closes the detail panel when the project changes", async () => {
		server.use(
			http.get(apiUrl("/projects"), () =>
				HttpResponse.json({
					data: [
						project({ id: "prj_1", name: "Payments" }),
						project({ id: "prj_2", name: "Ledger" }),
					],
					next_cursor: null,
				}),
			),
			listOf(ingressRequest()),
			http.get(apiUrl("/requests/req_1"), () =>
				HttpResponse.json(ingressRequest()),
			),
		);
		const { user, router } = renderApp("/requests?project_id=prj_1");
		await user.click(await screen.findByText("pi_123"));
		expect(await screen.findByRole("dialog")).toBeInTheDocument();
		await router.navigate({
			to: "/requests",
			search: { project_id: "prj_2" },
		});
		await waitFor(() =>
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
		);
	});

	it("does not open the panel when following the event link", async () => {
		server.use(listOf(ingressRequest()));
		const { user, router } = renderApp("/requests?project_id=prj_1");
		await user.click(await screen.findByRole("link", { name: "evt_1" }));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/events/evt_1"),
		);
	});
});
