import { QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { SetupPage } from "@/pages/SetupPage";
import { createQueryClient } from "@/router";
import { renderApp } from "../helpers/render";
import { apiUrl, server } from "../helpers/server";

function renderBare(page: ReactNode) {
	const queryClient = createQueryClient();
	const rootRoute = createRootRoute({ component: () => page });
	const router = createRouter({
		routeTree: rootRoute,
		history: createMemoryHistory({ initialEntries: ["/setup"] }),
	});
	const user = userEvent.setup();
	render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return { user };
}

function setupOpen() {
	server.use(
		http.get(apiUrl("/auth/state"), () =>
			HttpResponse.json({ setup_required: true, turnstile_site_key: null }),
		),
	);
}

function setupWithSiteKey() {
	server.use(
		http.get(apiUrl("/auth/state"), () =>
			HttpResponse.json({
				setup_required: true,
				turnstile_site_key: "1x00000000000000000000AA",
			}),
		),
	);
}

function stubTurnstile() {
	const challenge: {
		callback?: (token: string) => void;
		expired?: () => void;
		error?: () => void;
	} = {};
	const render = vi.fn(
		(
			_el: HTMLElement,
			opts: {
				callback: (token: string) => void;
				"expired-callback"?: () => void;
				"error-callback"?: () => void;
			},
		) => {
			challenge.callback = opts.callback;
			challenge.expired = opts["expired-callback"];
			challenge.error = opts["error-callback"];
			return "widget-1";
		},
	);
	const reset = vi.fn();
	window.turnstile = { render, reset };
	return { render, reset, challenge };
}

async function fill(
	user: ReturnType<typeof renderApp>["user"],
	confirm = "correct-horse",
) {
	await user.type(await screen.findByLabelText("Username"), "admin");
	await user.type(screen.getByLabelText("Password"), "correct-horse");
	await user.type(screen.getByLabelText("Confirm password"), confirm);
}

describe("SetupPage", () => {
	it("uses the exact headings, description, and submit label", async () => {
		setupOpen();
		renderApp("/setup");
		expect(
			await screen.findByRole("heading", { name: "Set up your instance" }),
		).toBeInTheDocument();
		expect(
			screen.getByText(
				"Create the first administrator account to get started.",
			),
		).toBeInTheDocument();
		expect(
			screen.getByRole("button", { name: "Create admin account" }),
		).toBeInTheDocument();
	});

	it("shows and hides the password without losing the value", async () => {
		setupOpen();
		const { user } = renderApp("/setup");
		const password = (await screen.findByLabelText(
			"Password",
		)) as HTMLInputElement;
		await user.type(password, "correct-horse");
		expect(password).toHaveAttribute("autoComplete", "new-password");
		await user.click(screen.getByRole("button", { name: "Show Password" }));
		expect(password).toHaveAttribute("type", "text");
		expect(password.value).toBe("correct-horse");
		await user.click(screen.getByRole("button", { name: "Hide Password" }));
		expect(password).toHaveAttribute("type", "password");
		expect(password.value).toBe("correct-horse");
	});

	it("does not claim Turnstile is off while auth-state is still pending", async () => {
		server.use(
			http.get(apiUrl("/auth/state"), () => new Promise<Response>(() => {})),
		);
		renderBare(<SetupPage />);
		expect(await screen.findByRole("status")).toBeInTheDocument();
		const submit = screen.getByRole("button", {
			name: "Create admin account",
		});
		expect(submit).toBeDisabled();
		expect(
			screen.queryByText(/bot protection is off/i),
		).not.toBeInTheDocument();
		expect(screen.queryByText(/turnstile is off/i)).not.toBeInTheDocument();
	});

	it("shows an error panel with Retry and blocks submission when auth-state fails", async () => {
		let fail = true;
		server.use(
			http.get(apiUrl("/auth/state"), () =>
				fail
					? HttpResponse.json({ error: "internal" }, { status: 500 })
					: HttpResponse.json({
							setup_required: true,
							turnstile_site_key: null,
						}),
			),
		);
		const { user } = renderBare(<SetupPage />);
		expect(
			await screen.findByText(/could not load setup/i),
		).toBeInTheDocument();
		const retry = screen.getByRole("button", { name: "Retry" });
		expect(
			screen.getByRole("button", { name: "Create admin account" }),
		).toBeDisabled();
		fail = false;
		await user.click(retry);
		expect(
			await screen.findByText(/bot protection is off/i),
		).toBeInTheDocument();
		expect(
			screen.getByRole("button", { name: "Create admin account" }),
		).toBeEnabled();
	});

	it("blocks submit and reports a password-confirm mismatch", async () => {
		setupOpen();
		const posted = vi.fn();
		server.use(
			http.post(apiUrl("/auth/setup"), async ({ request }) => {
				posted(await request.json());
				return HttpResponse.json({}, { status: 201 });
			}),
		);
		const { user } = renderApp("/setup");
		await fill(user, "correct-horsx");
		await user.click(
			screen.getByRole("button", { name: "Create admin account" }),
		);
		expect(
			await screen.findByText("Passwords do not match"),
		).toBeInTheDocument();
		expect(posted).not.toHaveBeenCalled();
	});

	it("shows the server's inline invalid_credentials error (401)", async () => {
		setupOpen();
		server.use(
			http.post(apiUrl("/auth/setup"), () =>
				HttpResponse.json({ error: "invalid_credentials" }, { status: 401 }),
			),
		);
		const { user } = renderApp("/setup");
		await fill(user);
		await user.click(
			screen.getByRole("button", { name: "Create admin account" }),
		);
		expect(await screen.findByText("invalid_credentials")).toBeInTheDocument();
	});

	it("shows the rate-limit message on a 429", async () => {
		setupOpen();
		server.use(
			http.post(apiUrl("/auth/setup"), () =>
				HttpResponse.json({ error: "too_many_attempts" }, { status: 429 }),
			),
		);
		const { user } = renderApp("/setup");
		await fill(user);
		await user.click(
			screen.getByRole("button", { name: "Create admin account" }),
		);
		expect(
			await screen.findByText("Too many attempts, try again in a minute"),
		).toBeInTheDocument();
	});

	it("sends a closed setup (409) to the login page", async () => {
		let open = true;
		server.use(
			http.get(apiUrl("/auth/state"), () =>
				HttpResponse.json({
					setup_required: open,
					turnstile_site_key: null,
				}),
			),
			http.post(apiUrl("/auth/setup"), () => {
				open = false;
				return HttpResponse.json({ error: "setup_closed" }, { status: 409 });
			}),
		);
		const { user, router } = renderApp("/setup");
		await fill(user);
		await user.click(
			screen.getByRole("button", { name: "Create admin account" }),
		);
		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
	});

	it("keeps the page and explains a setup refused for SSO bootstrap", async () => {
		server.use(
			http.get(apiUrl("/auth/state"), () =>
				HttpResponse.json({
					setup_required: true,
					turnstile_site_key: null,
					sso: null,
				}),
			),
			http.post(apiUrl("/auth/setup"), () =>
				HttpResponse.json({ error: "setup_via_sso" }, { status: 409 }),
			),
		);
		const { user, router } = renderApp("/setup");
		await fill(user);
		await user.click(
			screen.getByRole("button", { name: "Create admin account" }),
		);
		expect(
			await screen.findByText(
				"Setup runs through SSO, but SSO is not configured correctly. Check the OIDC settings.",
			),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/setup");
	});

	it("navigates home after a successful setup", async () => {
		let open = true;
		server.use(
			http.get(apiUrl("/auth/state"), () =>
				HttpResponse.json({
					setup_required: open,
					turnstile_site_key: null,
				}),
			),
			http.post(apiUrl("/auth/setup"), () => {
				open = false;
				return HttpResponse.json(
					{ username: "admin", role: "admin" },
					{ status: 201 },
				);
			}),
		);
		const { user, router } = renderApp("/setup");
		await fill(user);
		await user.click(
			screen.getByRole("button", { name: "Create admin account" }),
		);
		await waitFor(() => expect(router.state.location.pathname).toBe("/"));
	});

	it("keeps submit disabled until Turnstile yields a token when a site key is set", async () => {
		setupWithSiteKey();
		const turnstile = stubTurnstile();
		renderApp("/setup");
		await screen.findByLabelText("Username");
		const submit = screen.getByRole("button", {
			name: "Create admin account",
		});
		expect(submit).toBeDisabled();
		await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
		turnstile.challenge.callback?.("token-1");
		await waitFor(() => expect(submit).toBeEnabled());
	});

	it("disables submit again when the challenge expires and surfaces a load error", async () => {
		setupWithSiteKey();
		const turnstile = stubTurnstile();
		const { user } = renderApp("/setup");
		await user.type(await screen.findByLabelText("Username"), "admin");
		const submit = screen.getByRole("button", {
			name: "Create admin account",
		});
		await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
		turnstile.challenge.callback?.("token-1");
		await waitFor(() => expect(submit).toBeEnabled());
		turnstile.challenge.expired?.();
		await waitFor(() => expect(submit).toBeDisabled());
		turnstile.challenge.error?.();
		expect(await screen.findByText(/failed to load/i)).toBeInTheDocument();
		expect(submit).toBeDisabled();
	});

	it("shows a neutral off notice when Turnstile is off", async () => {
		setupOpen();
		renderApp("/setup");
		expect(
			await screen.findByText(/bot protection is off/i),
		).toBeInTheDocument();
	});

	it("sends only one setup POST when submitted twice while pending", async () => {
		setupOpen();
		let posted = 0;
		let release!: (value: Response) => void;
		server.use(
			http.post(
				apiUrl("/auth/setup"),
				() =>
					new Promise<Response>((resolve) => {
						posted++;
						release = resolve;
					}),
			),
		);
		const { user, router } = renderApp("/setup");
		await fill(user);
		const submit = screen.getByRole("button", {
			name: "Create admin account",
		});
		await user.click(submit);
		await waitFor(() => expect(submit).toBeDisabled());
		await user.click(submit);
		release(HttpResponse.json({ username: "admin", role: "admin" }));
		await waitFor(() => expect(router.state.location.pathname).toBe("/"));
		expect(posted).toBe(1);
	});

	it("never trims the password it sends", async () => {
		setupOpen();
		const posted = vi.fn();
		server.use(
			http.post(apiUrl("/auth/setup"), async ({ request }) => {
				posted(await request.json());
				return HttpResponse.json({ username: "admin", role: "admin" });
			}),
		);
		const { user } = renderApp("/setup");
		await user.type(await screen.findByLabelText("Username"), "admin");
		await user.type(screen.getByLabelText("Password"), "  correct horse  ");
		await user.type(
			screen.getByLabelText("Confirm password"),
			"  correct horse  ",
		);
		await user.click(
			screen.getByRole("button", { name: "Create admin account" }),
		);
		await waitFor(() =>
			expect(posted).toHaveBeenCalledWith(
				expect.objectContaining({ password: "  correct horse  " }),
			),
		);
	});
	it("links invalid username and password fields to their errors", async () => {
		setupOpen();
		const posted = vi.fn();
		server.use(
			http.post(apiUrl("/auth/setup"), () => {
				posted();
				return HttpResponse.json({}, { status: 201 });
			}),
		);
		const { user } = renderApp("/setup");
		const username = await screen.findByLabelText("Username");
		const password = screen.getByLabelText("Password");
		expect(username).toHaveAttribute("aria-describedby", "setup-username-help");
		expect(password).toHaveAttribute("aria-describedby", "setup-password-help");
		await user.click(
			screen.getByRole("button", { name: "Create admin account" }),
		);
		await waitFor(() =>
			expect(username).toHaveAttribute(
				"aria-describedby",
				"setup-username-help setup-username-error",
			),
		);
		expect(password).toHaveAttribute(
			"aria-describedby",
			"setup-password-help setup-password-error",
		);
		expect(username).toHaveAccessibleDescription(/3–64 characters/);
		expect(posted).not.toHaveBeenCalled();
	});

	it("shows and hides the confirmation without losing the value", async () => {
		setupOpen();
		const { user } = renderApp("/setup");
		const confirm = (await screen.findByLabelText(
			"Confirm password",
		)) as HTMLInputElement;
		await user.type(confirm, "correct-horse");
		await user.click(
			screen.getByRole("button", { name: "Show Confirm password" }),
		);
		expect(confirm).toHaveAttribute("type", "text");
		await user.click(
			screen.getByRole("button", { name: "Hide Confirm password" }),
		);
		expect(confirm).toHaveAttribute("type", "password");
		expect(confirm.value).toBe("correct-horse");
	});

	it("offers only SSO when bootstrap is via OIDC_ADMIN_EMAILS", async () => {
		server.use(
			http.get(apiUrl("/auth/state"), () =>
				HttpResponse.json({
					setup_required: true,
					turnstile_site_key: null,
					sso: { display_name: "Fake IdP", setup_via_sso: true },
				}),
			),
		);
		renderApp("/setup");
		const link = await screen.findByRole("link", {
			name: "Sign in with Fake IdP",
		});
		expect(link).toHaveAttribute(
			"href",
			"/api/admin/v1/auth/sso/start?next=%2F",
		);
		expect(
			screen.getByText(
				"Sign in with an admin email listed in OIDC_ADMIN_EMAILS.",
			),
		).toBeInTheDocument();
		expect(screen.queryByLabelText("Username")).not.toBeInTheDocument();
		expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Create admin account" }),
		).not.toBeInTheDocument();
	});

	it("keeps the password form and hides SSO when SSO is on without admin emails", async () => {
		server.use(
			http.get(apiUrl("/auth/state"), () =>
				HttpResponse.json({
					setup_required: true,
					turnstile_site_key: null,
					sso: { display_name: "Fake IdP", setup_via_sso: false },
				}),
			),
		);
		renderApp("/setup");
		expect(await screen.findByLabelText("Username")).toBeInTheDocument();
		expect(screen.getByLabelText("Password")).toBeInTheDocument();
		expect(
			screen.queryByRole("link", { name: /sign in with/i }),
		).not.toBeInTheDocument();
	});
});
