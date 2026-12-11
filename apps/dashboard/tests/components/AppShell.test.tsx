import { screen, waitFor, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { renderApp } from "../helpers/render";
import { apiUrl, meFor, server } from "../helpers/server";

async function selectAccountAction(user: UserEvent, name: string) {
	await user.click(await screen.findByRole("button", { name: /^Account:/ }));
	await user.click(await screen.findByRole("menuitem", { name }));
}

async function confirmLogout(user: UserEvent) {
	await selectAccountAction(user, "Log out");
	const dialog = await screen.findByRole("dialog", { name: "Log out?" });
	await user.click(within(dialog).getByRole("button", { name: "Log out" }));
}

describe("AppShell", () => {
	it("shows the signed-in user and every nav item to an admin", async () => {
		renderApp("/");
		expect(await screen.findByText("admin@example.com")).toBeInTheDocument();
		for (const name of [
			"Overview",
			"Projects",
			"Endpoints",
			"Events",
			"Requests",
			"Failures",
			"Audit",
			"Settings",
		]) {
			expect(screen.getByRole("link", { name })).toBeInTheDocument();
		}
	});

	it("places the project picker before the breadcrumb without deployment cards", async () => {
		const { user, router } = renderApp("/events");
		const picker = await screen.findByRole("combobox", {
			name: "Active project",
		});
		const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
		expect(
			picker.compareDocumentPosition(breadcrumb) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(screen.queryByText("Hookflare instance")).not.toBeInTheDocument();
		expect(screen.queryByText("Current deployment")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Open navigation" }));
		expect(
			within(await screen.findByRole("dialog")).queryByText(
				"Hookflare instance",
			),
		).not.toBeInTheDocument();
		await user.keyboard("{Escape}");
		await user.click(screen.getByRole("link", { name: "Hookflare home" }));
		await waitFor(() => expect(router.state.location.pathname).toBe("/"));
	});

	it("hides Audit from viewers", async () => {
		renderApp("/", { role: "viewer" });
		await screen.findByText("viewer@example.com");
		expect(
			screen.queryByRole("link", { name: "Audit" }),
		).not.toBeInTheDocument();
	});

	it("shows Requests to viewers", async () => {
		renderApp("/", { role: "viewer" });
		await screen.findByText("viewer@example.com");
		expect(screen.getByRole("link", { name: "Requests" })).toBeInTheDocument();
	});

	it("refetches /me after a 403 from any call", async () => {
		let meCalls = 0;
		server.use(
			http.get(apiUrl("/me"), () => {
				meCalls++;
				return HttpResponse.json({
					username: "admin@example.com",
					role: "admin",
					permissions: ["events.read"],
				});
			}),
		);
		server.use(
			http.get(apiUrl("/projects"), () =>
				HttpResponse.json(
					{ error: "forbidden", required: "events.read" },
					{ status: 403 },
				),
			),
		);
		const { queryClient } = renderApp("/");
		await screen.findByText("admin@example.com");
		await queryClient
			.fetchQuery({
				queryKey: ["probe403"],
				queryFn: () => import("@/lib/api").then((m) => m.api.get("/projects")),
			})
			.catch(() => {});
		await waitFor(() => expect(meCalls).toBeGreaterThanOrEqual(2));
	});

	it("shows an error with Retry when /me fails with a non-403 error", async () => {
		let fail = true;
		server.use(
			http.get(apiUrl("/me"), () =>
				fail
					? HttpResponse.json({ error: "internal" }, { status: 500 })
					: HttpResponse.json({
							username: "admin@example.com",
							role: "admin",
							permissions: ["events.read"],
						}),
			),
		);
		const { user } = renderApp("/");
		await user.click(await screen.findByRole("button", { name: "Retry" }));
		expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
		fail = false;
		await user.click(screen.getByRole("button", { name: "Retry" }));
		expect(await screen.findByText("admin@example.com")).toBeInTheDocument();
	});

	it("keeps account actions in a keyboard-accessible header menu", async () => {
		const { user } = renderApp("/");
		const header = await screen.findByRole("banner");
		const trigger = within(header).getByRole("button", {
			name: "Account: admin@example.com, admin",
		});
		expect(screen.queryByRole("menu")).not.toBeInTheDocument();
		trigger.focus();
		await user.keyboard("{Enter}");
		const menu = await screen.findByRole("menu");
		expect(
			within(menu).getByRole("menuitem", { name: "Change password" }),
		).toBeInTheDocument();
		expect(
			within(menu).getByRole("menuitem", { name: "Log out" }),
		).toBeInTheDocument();
		await user.keyboard("{Escape}");
		await waitFor(() =>
			expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
		);
		expect(trigger).toHaveFocus();
	});

	it("returns focus to the account trigger after closing the password dialog", async () => {
		const { user } = renderApp("/");
		await selectAccountAction(user, "Change password");
		expect(
			await screen.findByRole("dialog", { name: "Change password" }),
		).toBeInTheDocument();
		expect(screen.queryByRole("menu")).not.toBeInTheDocument();
		await user.keyboard("{Escape}");
		const trigger = await screen.findByRole("button", { name: /^Account:/ });
		await waitFor(() => expect(trigger).toHaveFocus());
	});

	it.each(["Cancel", "Escape"])(
		"stays signed in when the logout dialog is dismissed with %s",
		async (dismissal) => {
			const loggedOut = vi.fn();
			server.use(
				http.post(apiUrl("/auth/logout"), () => {
					loggedOut();
					return new HttpResponse(null, { status: 204 });
				}),
			);
			const { user, router } = renderApp("/events");
			const trigger = await screen.findByRole("button", { name: /^Account:/ });
			await selectAccountAction(user, "Log out");
			const dialog = await screen.findByRole("dialog", { name: "Log out?" });
			const cancel = within(dialog).getByRole("button", { name: "Cancel" });
			expect(cancel).toHaveFocus();
			expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();
			if (dismissal === "Cancel") {
				await user.click(cancel);
			} else {
				await user.keyboard("{Escape}");
			}
			await waitFor(() => expect(dialog).not.toBeInTheDocument());
			await waitFor(() => expect(trigger).toHaveFocus());
			expect(loggedOut).not.toHaveBeenCalled();
			expect(router.state.location.pathname).toBe("/events");
		},
	);

	it("logs out via POST /auth/logout only after confirmation and navigates to /login", async () => {
		const loggedOut = vi.fn();
		server.use(
			http.post(apiUrl("/auth/logout"), () => {
				loggedOut();
				return new HttpResponse(null, { status: 204 });
			}),
		);
		const { user, router } = renderApp("/");
		await screen.findByText("admin@example.com");
		await selectAccountAction(user, "Log out");
		const dialog = await screen.findByRole("dialog", { name: "Log out?" });
		expect(loggedOut).not.toHaveBeenCalled();
		await user.click(within(dialog).getByRole("button", { name: "Log out" }));
		await waitFor(() => expect(loggedOut).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
	});

	it("changes the password and shows Current password is incorrect on wrong_password", async () => {
		const changed = vi.fn();
		server.use(
			http.post(apiUrl("/me/password"), async ({ request }) => {
				changed(await request.json());
				return HttpResponse.json({ error: "wrong_password" }, { status: 401 });
			}),
		);
		const { user } = renderApp("/");
		await screen.findByText("admin@example.com");
		await selectAccountAction(user, "Change password");
		await user.type(
			await screen.findByLabelText("Current password"),
			"old-password-is-long",
		);
		await user.type(
			screen.getByLabelText("New password"),
			"a-brand-new-password",
		);
		await user.type(
			screen.getByLabelText("Confirm new password"),
			"a-brand-new-password",
		);
		await user.click(screen.getByRole("button", { name: "Save password" }));
		await waitFor(() =>
			expect(changed).toHaveBeenCalledWith({
				current_password: "old-password-is-long",
				new_password: "a-brand-new-password",
			}),
		);
		expect(
			await screen.findByText("Current password is incorrect"),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Sign in" }),
		).not.toBeInTheDocument();
	});

	it("shows SSO copy when password changes are refused while SSO-only", async () => {
		server.use(
			http.post(apiUrl("/me/password"), () =>
				HttpResponse.json(
					{ error: "password_login_disabled" },
					{ status: 403 },
				),
			),
		);
		const { user } = renderApp("/");
		await screen.findByText("admin@example.com");
		await selectAccountAction(user, "Change password");
		await user.type(
			await screen.findByLabelText("Current password"),
			"old-password-is-long",
		);
		await user.type(
			screen.getByLabelText("New password"),
			"a-brand-new-password",
		);
		await user.type(
			screen.getByLabelText("Confirm new password"),
			"a-brand-new-password",
		);
		await user.click(screen.getByRole("button", { name: "Save password" }));
		expect(
			await screen.findByText("Password sign-in is disabled. Use SSO."),
		).toBeInTheDocument();
	});

	it("preserves leading/trailing spaces in the new password", async () => {
		const changed = vi.fn();
		server.use(
			http.post(apiUrl("/me/password"), async ({ request }) => {
				changed(await request.json());
				return new HttpResponse(null, { status: 204 });
			}),
		);
		const { user } = renderApp("/");
		await screen.findByText("admin@example.com");
		await selectAccountAction(user, "Change password");
		await user.type(
			await screen.findByLabelText("Current password"),
			"old-password-is-long",
		);
		await user.type(
			screen.getByLabelText("New password"),
			"  secret-with-spaces  ",
		);
		await user.type(
			screen.getByLabelText("Confirm new password"),
			"  secret-with-spaces  ",
		);
		await user.click(screen.getByRole("button", { name: "Save password" }));
		await waitFor(() =>
			expect(changed).toHaveBeenCalledWith({
				current_password: "old-password-is-long",
				new_password: "  secret-with-spaces  ",
			}),
		);
	});

	it("sends an expired session to /login?next=<here> on a 401", async () => {
		server.use(
			http.get(apiUrl("/projects"), () =>
				HttpResponse.json({ error: "unauthorized" }, { status: 401 }),
			),
		);
		const { queryClient, router } = renderApp("/projects");
		await screen.findByText("admin@example.com");
		await queryClient
			.fetchQuery({
				queryKey: ["probe401"],
				queryFn: () => import("@/lib/api").then((m) => m.api.get("/projects")),
			})
			.catch(() => {});
		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
		await waitFor(() =>
			expect(router.state.location.search).toMatchObject({
				next: "/projects",
			}),
		);
	});

	it("renders the Monitor, Configure, and Administer navigation groups", async () => {
		renderApp("/");
		await screen.findByText("admin@example.com");
		for (const group of ["Monitor", "Configure", "Administer"]) {
			expect(screen.getByRole("heading", { name: group })).toBeInTheDocument();
		}
	});

	it.each(["/", "/?range=7d"])("marks Overview active at %s", async (path) => {
		server.use(
			http.get(apiUrl("/overview"), () =>
				HttpResponse.json({ error: "internal" }, { status: 500 }),
			),
		);
		renderApp(path);
		const nav = await screen.findByRole("navigation", { name: "Main" });
		const overview = within(nav).getByRole("link", { name: "Overview" });
		expect(overview).toHaveAttribute("aria-current", "page");
		expect(overview).toHaveClass("bg-selected", "font-medium");
	});

	it("marks a detail route's parent nav item active with background and weight", async () => {
		server.use(
			http.get(apiUrl("/events/evt_1"), () =>
				HttpResponse.json({ error: "not_found" }, { status: 404 }),
			),
		);
		renderApp("/events/evt_1");
		await screen.findByText("admin@example.com");
		const nav = screen.getByRole("navigation", { name: "Main" });
		const events = within(nav).getByRole("link", { name: "Events" });
		expect(events).toHaveClass("bg-selected");
		expect(events).toHaveClass("font-medium");
		expect(events).toHaveAttribute("aria-current", "page");
		const failures = within(nav).getByRole("link", { name: "Failures" });
		expect(failures).not.toHaveClass("bg-selected");
		expect(failures).not.toHaveClass("font-medium");
		expect(failures).not.toHaveAttribute("aria-current");
		expect(
			within(nav).getByRole("link", { name: "Overview" }),
		).not.toHaveAttribute("aria-current");
	});

	it("opens the navigation drawer, closes it with Escape, and restores focus", async () => {
		const { user } = renderApp("/");
		await screen.findByText("admin@example.com");
		const trigger = screen.getByRole("button", { name: "Open navigation" });
		await user.click(trigger);
		const drawer = await screen.findByRole("dialog");
		expect(
			within(drawer).getByRole("link", { name: "Events" }),
		).toBeInTheDocument();
		expect(drawer.contains(document.activeElement)).toBe(true);
		await user.tab();
		await user.tab();
		expect(drawer.contains(document.activeElement)).toBe(true);
		await user.keyboard("{Escape}");
		await waitFor(() =>
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
		);
		expect(trigger).toHaveFocus();
	});

	it("closes the navigation drawer after navigating from it", async () => {
		const { user, router } = renderApp("/events");
		await screen.findByText("admin@example.com");
		await user.click(screen.getByRole("button", { name: "Open navigation" }));
		const drawer = await screen.findByRole("dialog");
		await user.click(within(drawer).getByRole("link", { name: "Failures" }));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/failures"),
		);
		await waitFor(() =>
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
		);
	});

	it("offers a skip link that targets the main content landmark", async () => {
		renderApp("/");
		await screen.findByText("admin@example.com");
		const skip = screen.getByRole("link", { name: "Skip to content" });
		expect(skip).toHaveAttribute("href", "#main-content");
		expect(screen.getByRole("main")).toHaveAttribute("id", "main-content");
	});

	it("clears cached data and lands on /login even when logout fails", async () => {
		const seeded = ["projects", "list", {}] as const;
		let attempts = 0;
		server.use(
			http.post(apiUrl("/auth/logout"), () => {
				attempts++;
				return HttpResponse.json({ error: "internal" }, { status: 500 });
			}),
		);
		const { user, router, queryClient } = renderApp("/");
		await screen.findByText("admin@example.com");
		queryClient.setQueryData(seeded, { data: [], next_cursor: null });
		expect(queryClient.getQueryData(seeded)).toBeDefined();
		await confirmLogout(user);
		await waitFor(() => expect(attempts).toBeGreaterThanOrEqual(1));
		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
		expect(queryClient.getQueryData(seeded)).toBeUndefined();
	});

	it("hides administrative navigation after a 403 downgrades /me", async () => {
		let role: "admin" | "viewer" = "admin";
		server.use(http.get(apiUrl("/me"), () => HttpResponse.json(meFor(role))));
		server.use(
			http.get(apiUrl("/projects"), () =>
				HttpResponse.json(
					{ error: "forbidden", required: "config.write" },
					{ status: 403 },
				),
			),
		);
		const { queryClient } = renderApp("/");
		await screen.findByText("admin@example.com");
		expect(screen.getByRole("link", { name: "Audit" })).toBeInTheDocument();
		role = "viewer";
		await queryClient
			.fetchQuery({
				queryKey: ["probe403"],
				queryFn: () => import("@/lib/api").then((m) => m.api.get("/projects")),
			})
			.catch(() => {});
		await screen.findByText("viewer@example.com");
		expect(
			screen.queryByRole("link", { name: "Audit" }),
		).not.toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Overview" })).toBeInTheDocument();
	});

	it("clears a seeded token secret from the cache on logout even when logout fails", async () => {
		const secret = "hf_seeded-secret-value";
		let attempts = 0;
		server.use(
			http.post(apiUrl("/auth/logout"), () => {
				attempts++;
				return HttpResponse.json({ error: "internal" }, { status: 500 });
			}),
		);
		const { user, router, queryClient } = renderApp("/");
		await screen.findByText("admin@example.com");
		queryClient.setQueryData(["users", "op", "tokens"], {
			data: [{ id: "tok_1", name: "smoke", token: secret }],
		});
		expect(JSON.stringify(queryClient.getQueryCache().getAll())).toContain(
			secret,
		);
		await confirmLogout(user);
		await waitFor(() => expect(attempts).toBeGreaterThanOrEqual(1));
		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
		for (const q of queryClient.getQueryCache().getAll()) {
			expect(JSON.stringify(q.state.data ?? null)).not.toContain(secret);
		}
	});

	it("offers password change to viewers", async () => {
		const { user } = renderApp("/", { role: "viewer" });
		await user.click(
			await screen.findByRole("button", {
				name: "Account: viewer@example.com, viewer",
			}),
		);
		expect(
			await screen.findByRole("menuitem", { name: "Change password" }),
		).toBeInTheDocument();
	});

	it("shows generic SSO text when no provider name", async () => {
		server.use(
			http.get(apiUrl("/me"), () =>
				HttpResponse.json({
					...meFor("viewer"),
					has_password: false,
					sso_provider_name: null,
				}),
			),
		);
		const { user } = renderApp("/");
		await user.click(
			await screen.findByRole("button", {
				name: "Account: viewer@example.com, viewer",
			}),
		);
		const menu = await screen.findByRole("menu");
		expect(within(menu).getByText("You sign in with SSO.")).toBeInTheDocument();
	});

	it("shows SSO sign-in text without a password form for SSO users", async () => {
		server.use(
			http.get(apiUrl("/me"), () =>
				HttpResponse.json({
					...meFor("viewer"),
					has_password: false,
					sso_provider_name: "Acme",
				}),
			),
		);
		const { user } = renderApp("/");
		await user.click(
			await screen.findByRole("button", {
				name: "Account: viewer@example.com, viewer",
			}),
		);
		const menu = await screen.findByRole("menu");
		expect(within(menu).getByText("Signs in with Acme")).toBeInTheDocument();
		expect(
			within(menu).queryByRole("menuitem", { name: "Change password" }),
		).not.toBeInTheDocument();
	});

	it("hides Change password while SSO-only", async () => {
		server.use(
			http.get(apiUrl("/auth/state"), () =>
				HttpResponse.json({
					setup_required: false,
					turnstile_site_key: null,
					sso_providers: [],
					password_login: false,
				}),
			),
		);
		const { user } = renderApp("/", { role: "viewer" });
		await user.click(
			await screen.findByRole("button", {
				name: "Account: viewer@example.com, viewer",
			}),
		);
		const menu = await screen.findByRole("menu");
		expect(
			within(menu).queryByRole("menuitem", { name: "Change password" }),
		).not.toBeInTheDocument();
	});

	it("keeps the password form for password users", async () => {
		const { user } = renderApp("/", { role: "viewer" });
		await selectAccountAction(user, "Change password");
		expect(
			await screen.findByRole("dialog", { name: "Change password" }),
		).toBeInTheDocument();
	});
	it("hides every navigation group from an account without events.read", async () => {
		server.use(
			http.get(apiUrl("/me"), () =>
				HttpResponse.json({ ...meFor("viewer"), permissions: [] }),
			),
		);
		renderApp("/settings");
		await screen.findByText("viewer@example.com");
		const nav = screen.getByRole("navigation", { name: "Main" });
		expect(within(nav).queryAllByRole("link")).toHaveLength(0);
		expect(within(nav).queryByText("Monitor")).not.toBeInTheDocument();
	});

	it("says so when no project is available for a project-scoped page", async () => {
		server.use(
			http.get(apiUrl("/projects"), () =>
				HttpResponse.json({ data: [], next_cursor: null }),
			),
		);
		renderApp("/events");
		expect(await screen.findByText("No projects available.")).toHaveAttribute(
			"role",
			"alert",
		);
		expect(
			screen.queryByRole("combobox", { name: "Active project" }),
		).not.toBeInTheDocument();
	});
});
