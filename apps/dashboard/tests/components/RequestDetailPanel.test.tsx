import { screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { ingressRequest, webhookEvent } from "../helpers/fixtures";
import { renderApp } from "../helpers/render";
import { apiUrl, server } from "../helpers/server";

async function open(request: ReturnType<typeof ingressRequest>) {
	server.use(
		http.get(apiUrl("/requests"), () =>
			HttpResponse.json({ data: [request], next_cursor: null }),
		),
		http.get(apiUrl("/requests/req_1"), () => HttpResponse.json(request)),
	);
	const app = renderApp("/requests?project_id=prj_1");
	await app.user.click(await screen.findByText("pi_123"));
	return within(await screen.findByRole("dialog"));
}

describe("RequestDetailPanel", () => {
	it("shows headers, hash, reason and an event link", async () => {
		server.use(
			http.get(apiUrl("/events/evt_1"), () =>
				HttpResponse.json(webhookEvent()),
			),
		);
		const panel = await open(ingressRequest({ reason: "mismatch" }));
		expect(await panel.findByText("content-type:")).toBeInTheDocument();
		expect(panel.getByText("application/json")).toBeInTheDocument();
		expect(panel.getByText("a".repeat(64))).toBeInTheDocument();
		expect(panel.getByText("mismatch")).toBeInTheDocument();
		expect(
			panel.queryByText("Some headers were dropped (8 KB limit)"),
		).not.toBeInTheDocument();
		expect(await panel.findByRole("link", { name: "evt_1" })).toHaveAttribute(
			"href",
			"/events/evt_1?project_id=prj_1",
		);
	});

	it("notes dropped headers", async () => {
		const panel = await open(ingressRequest({ headers_truncated: true }));
		expect(
			await panel.findByText("Some headers were dropped (8 KB limit)"),
		).toBeInTheDocument();
	});

	it("handles a request without event, hash or headers", async () => {
		const panel = await open(
			ingressRequest({
				event_id: null,
				payload_sha256: null,
				headers: null,
			}),
		);
		expect(await panel.findByText("No headers stored.")).toBeInTheDocument();
		expect(panel.getAllByText("—")).toHaveLength(2);
	});

	it("says when the event is gone from hot storage", async () => {
		server.use(
			http.get(apiUrl("/events/evt_1"), () =>
				HttpResponse.json({ error: "not_found" }, { status: 404 }),
			),
		);
		const panel = await open(ingressRequest());
		expect(
			await panel.findByText("Event no longer in hot storage"),
		).toBeInTheDocument();
	});

	it("shows an error when the request cannot be loaded", async () => {
		server.use(
			http.get(apiUrl("/requests"), () =>
				HttpResponse.json({ data: [ingressRequest()], next_cursor: null }),
			),
			http.get(apiUrl("/requests/req_1"), () =>
				HttpResponse.json({ error: "not_found" }, { status: 404 }),
			),
		);
		const { user } = renderApp("/requests?project_id=prj_1");
		await user.click(await screen.findByText("pi_123"));
		expect(
			await screen.findByText("Could not load this request."),
		).toBeInTheDocument();
	});
});
