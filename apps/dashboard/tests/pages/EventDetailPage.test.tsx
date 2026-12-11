import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { EventDetailPage } from "@/pages/EventDetailPage";
import { createQueryClient } from "@/router";
import { attempt, delivery, webhookEvent } from "../helpers/fixtures";
import { renderApp } from "../helpers/render";
import { apiUrl, meFor, server } from "../helpers/server";

const detail = (o = {}) =>
	http.get(apiUrl("/events/evt_1"), () => HttpResponse.json(webhookEvent(o)));

const { createObjectURL, revokeObjectURL } = URL;

describe("Event Detail", () => {
	it("links to the request log with the retention window when received more than once", async () => {
		server.use(detail({ request_count: 3 }));
		renderApp("/events/evt_1");
		const link = await screen.findByRole("link", {
			name: "Received 3 times in the last 14 days",
		});
		expect(link).toHaveAttribute(
			"href",
			expect.stringMatching(/^\/requests\?.*event_id=evt_1/),
		);
		expect(link.getAttribute("href")).toContain("project_id=prj_1");
	});
	it("says recently while the settings are unavailable", async () => {
		server.use(
			detail({ request_count: 2 }),
			http.get(apiUrl("/settings"), () =>
				HttpResponse.json({ error: "forbidden" }, { status: 403 }),
			),
		);
		renderApp("/events/evt_1");
		expect(
			await screen.findByRole("link", { name: "Received 2 times recently" }),
		).toBeInTheDocument();
	});
	it("shows no received line for a single request", async () => {
		server.use(detail({ request_count: 1 }));
		renderApp("/events/evt_1");
		await screen.findByRole("heading", { name: "evt_1" });
		expect(screen.queryByText(/Received \d+ times/)).not.toBeInTheDocument();
	});
	it("shows the resolved source in the header and falls back to its exact ID", async () => {
		let sourceLoads = 0;
		server.use(
			detail({ source_id: "src_named" }),
			http.get(apiUrl("/sources/src_named"), () => {
				sourceLoads++;
				return HttpResponse.json({
					id: "src_named",
					name: "Production webhook",
				});
			}),
		);
		renderApp("/events/evt_1");
		const heading = await screen.findByRole("heading", { name: "evt_1" });
		expect(heading.parentElement).toHaveTextContent("src_named");
		await waitFor(() =>
			expect(heading.parentElement).toHaveTextContent("Production webhook"),
		);
		expect(sourceLoads).toBe(1);
	});
	it("does not disable Replay on a different event after discovering a missing payload", async () => {
		server.use(
			detail(),
			http.get(apiUrl("/events/evt_2"), () =>
				HttpResponse.json(webhookEvent({ id: "evt_2" })),
			),
			http.get(apiUrl("/events/evt_1/payload"), () =>
				HttpResponse.json({ error: "payload_missing" }, { status: 404 }),
			),
		);
		server.use(
			http.get(apiUrl("/me"), () => HttpResponse.json(meFor("operator"))),
		);
		const user = userEvent.setup();
		const queryClient = createQueryClient();
		const page = (id: string) => (
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<EventDetailPage eventId={id} projectId="prj_1" />
				</TooltipProvider>
			</QueryClientProvider>
		);
		const { rerender } = render(page("evt_1"));
		await screen.findByRole("heading", { name: "evt_1" });
		await user.click(screen.getByRole("tab", { name: /payload/i }));
		await user.click(screen.getByRole("button", { name: "Show payload" }));
		expect(
			await screen.findByRole("button", { name: "Replay" }),
		).toBeDisabled();
		rerender(page("evt_2"));
		await screen.findByRole("heading", { name: "evt_2" });
		expect(screen.getByRole("button", { name: "Replay" })).toBeEnabled();
	});
	it("selects the attempt by delivery and attempt ID despite overlapping numbers and refreshed objects", async () => {
		let revision = 0;
		server.use(
			http.get(apiUrl("/events/evt_1"), () =>
				HttpResponse.json(
					webhookEvent({
						deliveries: [
							delivery({
								id: "original",
								attempts: [
									attempt({
										id: "original-1",
										response_snippet: revision
											? "original refreshed"
											: "original response",
									}),
								],
							}),
							delivery({
								id: "replay",
								kind: "replay",
								created_at: delivery().created_at + 1000,
								attempts: [
									attempt({
										id: "replay-1",
										response_snippet: "replay response",
									}),
								],
							}),
						],
					}),
				),
			),
		);
		const { user } = renderApp("/events/evt_1");
		expect(await screen.findByText("replay response")).toBeInTheDocument();
		const original = screen.getByRole("region", { name: /delivery original/i });
		await user.click(
			within(original).getByRole("button", { name: /expand delivery/i }),
		);
		await user.click(
			within(original).getByRole("button", { name: /attempt #1/i }),
		);
		expect(screen.getByRole("tabpanel")).toHaveTextContent("original response");
		revision = 1;
		await user.click(screen.getByRole("button", { name: /refresh event/i }));
		await waitFor(() =>
			expect(screen.getByRole("tabpanel")).toHaveTextContent(
				"original refreshed",
			),
		);
	});

	it("falls back to the newest available attempt when a selected ID disappears", async () => {
		let changed = false;
		server.use(
			http.get(apiUrl("/events/evt_1"), () =>
				HttpResponse.json(
					webhookEvent({
						deliveries: [
							delivery({
								attempts: changed
									? [
											attempt({
												id: "new",
												attempt_no: 2,
												response_snippet: "new response",
											}),
										]
									: [attempt({ response_snippet: "old response" })],
							}),
						],
					}),
				),
			),
		);
		const { user } = renderApp("/events/evt_1");
		expect(await screen.findByText("old response")).toBeInTheDocument();
		changed = true;
		await user.click(screen.getByRole("button", { name: /refresh event/i }));
		await waitFor(() =>
			expect(screen.getByRole("tabpanel")).toHaveTextContent("new response"),
		);
	});
	it("lists deliveries newest first", async () => {
		server.use(
			detail({
				deliveries: [
					delivery(),
					delivery({
						id: "dlv_2",
						kind: "replay",
						created_at: delivery().created_at + 60_000,
						created_by: "ops@example.com",
						status: "delivered",
					}),
				],
			}),
		);
		renderApp("/events/evt_1");
		const sections = await screen.findAllByRole("region", {
			name: /^Delivery dlv_/,
		});
		expect(within(sections[0]).getByText("dlv_2")).toBeInTheDocument();
		expect(within(sections[1]).getByText("dlv_1")).toBeInTheDocument();
	});

	it("loads the payload only on click", async () => {
		const scopes: (string | null)[] = [];
		server.use(
			detail(),
			http.get(apiUrl("/events/evt_1/payload"), ({ request }) => {
				scopes.push(new URL(request.url).searchParams.get("project_id"));
				return HttpResponse.text('{"a":1}', {
					headers: { "content-type": "application/json" },
				});
			}),
		);
		const { user } = renderApp("/events/evt_1", { role: "operator" });
		await screen.findByText("dlv_1");
		expect(scopes).toEqual([]);
		await user.click(screen.getByRole("tab", { name: /payload/i }));
		expect(scopes).toEqual([]);
		await user.click(screen.getByRole("button", { name: "Show payload" }));
		const payloadSection = screen.getByText("Payload").closest("section");
		expect(payloadSection).not.toBeNull();
		expect(
			await within(payloadSection as HTMLElement).findByRole("list", {
				name: "JSON",
			}),
		).toBeInTheDocument();
		expect(scopes).toEqual(["prj_1"]);
	});

	it("renders an HTML payload as text without tripping the session banner", async () => {
		server.use(
			detail({ content_type: "text/html" }),
			http.get(
				apiUrl("/events/evt_1/payload"),
				() =>
					new HttpResponse("<b>hi</b>", {
						headers: { "content-type": "text/html" },
					}),
			),
		);
		const { user } = renderApp("/events/evt_1", { role: "operator" });
		await screen.findByText("dlv_1");
		await user.click(screen.getByRole("tab", { name: /payload/i }));
		await user.click(
			await screen.findByRole("button", { name: "Show payload" }),
		);
		expect(await screen.findByText("<b>hi</b>")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("shows a binary payload as a notice and downloads the original bytes", async () => {
		const blobs: Blob[] = [];
		Object.assign(URL, {
			createObjectURL: (b: Blob) => {
				blobs.push(b);
				return "blob:x";
			},
			revokeObjectURL: () => {},
		});
		onTestFinished(() => {
			Object.assign(URL, { createObjectURL, revokeObjectURL });
		});
		server.use(
			detail({ content_type: "application/octet-stream" }),
			http.get(
				apiUrl("/events/evt_1/payload"),
				() =>
					new HttpResponse(new Uint8Array([0xff, 0xfe, 0x00]), {
						headers: { "content-type": "application/octet-stream" },
					}),
			),
		);
		const { user } = renderApp("/events/evt_1", { role: "operator" });
		await screen.findByText("dlv_1");
		await user.click(screen.getByRole("tab", { name: /payload/i }));
		await user.click(
			await screen.findByRole("button", { name: "Show payload" }),
		);
		expect(
			await screen.findByText(/binary payload \(3 bytes\)/i),
		).toBeInTheDocument();
		const payloadSection = screen
			.getByText("Payload")
			.closest("section") as HTMLElement;
		expect(
			within(payloadSection).queryByRole("list", { name: "JSON" }),
		).toBeNull();
		await user.click(
			within(payloadSection).getByRole("button", { name: "Download" }),
		);
		expect(blobs).toHaveLength(1);
		expect(blobs[0].type).toBe("application/octet-stream");
		const bytes = await new Promise<ArrayBuffer>((resolve) => {
			const r = new FileReader();
			r.onload = () => resolve(r.result as ArrayBuffer);
			r.readAsArrayBuffer(blobs[0]);
		});
		expect([...new Uint8Array(bytes)]).toEqual([0xff, 0xfe, 0x00]);
	});

	it("shows payload_missing as no longer available", async () => {
		server.use(
			detail(),
			http.get(apiUrl("/events/evt_1/payload"), () =>
				HttpResponse.json({ error: "payload_missing" }, { status: 404 }),
			),
		);
		const { user } = renderApp("/events/evt_1", { role: "operator" });
		await screen.findByText("dlv_1");
		await user.click(screen.getByRole("tab", { name: /payload/i }));
		await user.click(screen.getByRole("button", { name: "Show payload" }));
		expect(
			await screen.findByText(/payload no longer available/i),
		).toBeInTheDocument();
	});

	it("hides payload and replay from viewers", async () => {
		server.use(detail());
		renderApp("/events/evt_1", { role: "viewer" });
		await screen.findByText("dlv_1");
		expect(
			screen.queryByRole("button", { name: "Show payload" }),
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Replay" }),
		).not.toBeInTheDocument();
	});

	it("shows an error with Retry for a non-404 failure", async () => {
		let fail = true;
		server.use(
			http.get(apiUrl("/events/evt_1"), () =>
				fail
					? HttpResponse.json({ error: "internal" }, { status: 500 })
					: HttpResponse.json(webhookEvent()),
			),
		);
		const { user } = renderApp("/events/evt_1");
		expect(await screen.findByText(/could not load/i)).toBeInTheDocument();
		fail = false;
		await user.click(screen.getByRole("button", { name: "Retry" }));
		expect(
			await screen.findByRole("heading", { name: "evt_1" }),
		).toBeInTheDocument();
	});

	it("places deliveries before the inspector in the DOM", async () => {
		server.use(detail());
		renderApp("/events/evt_1", { role: "operator" });
		const deliveries = await screen.findByRole("heading", {
			name: /deliveries/i,
		});
		const inspector = await screen.findByRole("heading", {
			name: /request inspector|inspector/i,
		});
		expect(
			deliveries.compareDocumentPosition(inspector) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("expands the newest delivery and collapses older ones", async () => {
		server.use(
			detail({
				deliveries: [
					delivery(),
					delivery({
						id: "dlv_2",
						created_at: delivery().created_at + 60_000,
					}),
				],
			}),
		);
		const { user } = renderApp("/events/evt_1", { role: "operator" });
		await screen.findByText("dlv_2");
		expect(screen.getByText("Attempt #1")).toBeInTheDocument();
		const older = screen.getByRole("region", { name: /dlv_1/i });
		expect(within(older).queryByText("Attempt #1")).not.toBeInTheDocument();
		await user.click(
			within(older).getByRole("button", { name: /dlv_1|expand|show/i }),
		);
		expect(within(older).getByText("Attempt #1")).toBeInTheDocument();
	});

	it("labels replay creation time instead of a second receipt", async () => {
		server.use(
			detail({
				deliveries: [
					delivery({
						id: "dlv_2",
						kind: "replay",
						created_at: delivery().created_at + 60_000,
						created_by: "ops@example.com",
						status: "delivered",
					}),
				],
			}),
		);
		renderApp("/events/evt_1", { role: "operator" });
		const replay = await screen.findByRole("region", { name: /dlv_2/i });
		expect(within(replay).getByText(/created/i)).toBeInTheDocument();
		expect(within(replay).queryByText(/^Received$/)).not.toBeInTheDocument();
	});

	it("fetches the payload once per explicit open, never on tab switch", async () => {
		let loads = 0;
		server.use(
			detail(),
			http.get(apiUrl("/events/evt_1/payload"), () => {
				loads++;
				return HttpResponse.text('{"a":1}', {
					headers: { "content-type": "application/json" },
				});
			}),
		);
		const { user } = renderApp("/events/evt_1", { role: "operator" });
		await screen.findByText("dlv_1");
		await user.click(screen.getByRole("tab", { name: /payload/i }));
		expect(loads).toBe(0);
		await user.click(screen.getByRole("tab", { name: /headers/i }));
		expect(loads).toBe(0);
		await user.click(screen.getByRole("tab", { name: /payload/i }));
		expect(loads).toBe(0);
		await user.click(screen.getByRole("button", { name: "Show payload" }));
		const payloadSection = screen.getByRole("tabpanel");
		expect(
			await within(payloadSection).findByRole("list", { name: "JSON" }),
		).toBeInTheDocument();
		expect(loads).toBe(1);
		await user.click(
			within(payloadSection).getByRole("button", { name: "Raw" }),
		);
		await user.click(
			within(payloadSection).getByRole("button", { name: "Tree" }),
		);
		expect(loads).toBe(1);
	});

	it("disables Replay after a confirmed missing payload", async () => {
		server.use(
			detail(),
			http.get(apiUrl("/events/evt_1/payload"), () =>
				HttpResponse.json({ error: "payload_missing" }, { status: 404 }),
			),
		);
		const { user } = renderApp("/events/evt_1", { role: "operator" });
		await screen.findByText("dlv_1");
		await user.click(screen.getByRole("tab", { name: /payload/i }));
		await user.click(screen.getByRole("button", { name: "Show payload" }));
		expect(
			await screen.findByText(/payload no longer available/i),
		).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /replay/i })).toBeDisabled();
		expect(screen.getByText(/replay needs the payload/i)).toBeInTheDocument();
	});

	it("offers an explicit Retry for a transient payload failure", async () => {
		let loads = 0;
		server.use(
			detail(),
			http.get(apiUrl("/events/evt_1/payload"), () => {
				loads++;
				return loads === 1
					? HttpResponse.json({ error: "internal" }, { status: 503 })
					: HttpResponse.text('{"a":1}', {
							headers: { "content-type": "application/json" },
						});
			}),
		);
		const { user } = renderApp("/events/evt_1", { role: "operator" });
		await screen.findByText("dlv_1");
		await user.click(screen.getByRole("tab", { name: /payload/i }));
		await user.click(screen.getByRole("button", { name: "Show payload" }));
		await user.click(await screen.findByRole("button", { name: "Retry" }));
		const payloadSection = screen.getByRole("tabpanel");
		expect(
			await within(payloadSection).findByRole("list", { name: "JSON" }),
		).toBeInTheDocument();
		expect(loads).toBe(2);
	});
	it("reports a missing event", async () => {
		server.use(
			http.get(
				apiUrl("/events/evt_gone"),
				() => new HttpResponse(null, { status: 404 }),
			),
		);
		renderApp("/events/evt_gone");
		expect(
			await screen.findByText("Event evt_gone was not found."),
		).toBeInTheDocument();
	});

	it("explains an event that has no deliveries yet", async () => {
		server.use(detail({ deliveries: [] }));
		renderApp("/events/evt_1");
		expect(
			await screen.findByText("No deliveries yet for this event."),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("region", { name: /^delivery /i }),
		).not.toBeInTheDocument();
	});

	it("inspects the highest-numbered attempt by default", async () => {
		server.use(
			detail({
				deliveries: [
					delivery({
						attempt_count: 3,
						attempts: [
							attempt({ id: "a1", attempt_no: 1, response_snippet: "first" }),
							attempt({ id: "a3", attempt_no: 3, response_snippet: "third" }),
							attempt({ id: "a2", attempt_no: 2, response_snippet: "second" }),
						],
					}),
				],
			}),
		);
		renderApp("/events/evt_1");
		await waitFor(() =>
			expect(screen.getByRole("tabpanel")).toHaveTextContent("third"),
		);
	});

	it("replays the event with a reason and refreshes it afterwards", async () => {
		let loads = 0;
		let sent: { url: URL; body: unknown } | undefined;
		server.use(
			http.get(apiUrl("/events/evt_1"), () => {
				loads++;
				return HttpResponse.json(webhookEvent());
			}),
			http.post(apiUrl("/events/evt_1/replay"), async ({ request }) => {
				sent = { url: new URL(request.url), body: await request.json() };
				return HttpResponse.json(
					{ delivery_id: "dlv_new", status: "pending", enqueued: true },
					{ status: 201 },
				);
			}),
		);
		const { user } = renderApp("/events/evt_1?project_id=prj_1", {
			role: "operator",
		});
		await user.click(await screen.findByRole("button", { name: "Replay" }));
		const dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByLabelText("Reason"), "backend fixed");
		const before = loads;
		await user.click(within(dialog).getByRole("button", { name: "Replay 1" }));
		expect(await within(dialog).findByText("dlv_new")).toBeInTheDocument();
		expect(sent?.body).toEqual({ reason: "backend fixed" });
		expect(sent?.url.searchParams.get("project_id")).toBe("prj_1");
		await waitFor(() => expect(loads).toBeGreaterThan(before));
	});
});
