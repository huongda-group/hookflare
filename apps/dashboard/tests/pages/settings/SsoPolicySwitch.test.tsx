import { screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { renderApp } from "../../helpers/render";
import { apiUrl, meFor, server } from "../../helpers/server";

function stubPolicy(overrides: Record<string, unknown> = {}) {
	server.use(
		http.get(apiUrl("/sso-providers/policy"), () =>
			HttpResponse.json({
				password_login: true,
				updated_at: 42,
				sso_admin_ready: true,
				password_only_users: 3,
				requester_keeps_access: false,
				...overrides,
			}),
		),
	);
}

describe("SsoPolicySwitch", () => {
	it("shows Off with the password hint while password login is allowed", async () => {
		stubPolicy();
		renderApp("/settings?tab=sso");
		const toggle = await screen.findByRole("switch", { name: "SSO only" });
		expect(toggle).not.toBeChecked();
		expect(toggle).toHaveAccessibleDescription(
			"Users can sign in with a password or SSO. Turn on to allow SSO sign-in only.",
		);
		expect(screen.getByText("Off")).toBeInTheDocument();
		expect(screen.getByText("Sign-in policy")).toBeInTheDocument();
	});

	it("shows On with the SSO hint while SSO only is on", async () => {
		stubPolicy({ password_login: false });
		renderApp("/settings?tab=sso");
		const toggle = await screen.findByRole("switch", { name: "SSO only" });
		expect(toggle).toBeChecked();
		expect(toggle).toHaveAccessibleDescription(
			"Everyone signs in with SSO. Password sign-in and Change password are off.",
		);
		expect(screen.getByText("On")).toBeInTheDocument();
	});

	it("disabled with hint when no SSO admin", async () => {
		stubPolicy({ sso_admin_ready: false });
		renderApp("/settings?tab=sso");
		const toggle = await screen.findByRole("switch", {
			name: "SSO only",
		});
		expect(toggle).toBeDisabled();
		expect(
			screen.getByText("At least one admin must sign in with SSO first."),
		).toBeInTheDocument();
	});

	it("confirm dialog shows count and self sign-out warning", async () => {
		stubPolicy();
		const { user } = renderApp("/settings?tab=sso");
		await user.click(await screen.findByRole("switch", { name: "SSO only" }));
		expect(
			await screen.findByText(
				"3 users without SSO will be signed out and their API tokens revoked. You will be signed out too.",
			),
		).toBeInTheDocument();
	});

	it("omits the self sign-out warning when the requester keeps access", async () => {
		stubPolicy({ requester_keeps_access: true });
		server.use(
			http.get(apiUrl("/me"), () =>
				HttpResponse.json({ ...meFor("admin"), sso_provider_name: null }),
			),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(await screen.findByRole("switch", { name: "SSO only" }));
		expect(
			await screen.findByText(
				"3 users without SSO will be signed out and their API tokens revoked.",
			),
		).toBeInTheDocument();
	});

	it("says no users lose access when every user can use SSO", async () => {
		stubPolicy({ password_only_users: 0, requester_keeps_access: true });
		const { user } = renderApp("/settings?tab=sso");
		await user.click(await screen.findByRole("switch", { name: "SSO only" }));
		expect(
			await screen.findByText("No users will lose access."),
		).toBeInTheDocument();
	});

	it("shows an inline error when the policy fails to load", async () => {
		server.use(
			http.get(apiUrl("/sso-providers/policy"), () =>
				HttpResponse.json({ error: "boom" }, { status: 500 }),
			),
		);
		renderApp("/settings?tab=sso");
		expect(
			await screen.findByText("Could not load the sign-in policy."),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("switch", { name: "SSO only" }),
		).not.toBeInTheDocument();
	});

	it("shows policy conflict copy and refetches the policy", async () => {
		const gets = vi.fn();
		server.use(
			http.get(apiUrl("/sso-providers/policy"), () => {
				gets();
				return HttpResponse.json({
					password_login: true,
					updated_at: 42,
					sso_admin_ready: true,
					password_only_users: 3,
					requester_keeps_access: true,
				});
			}),
			http.put(apiUrl("/sso-providers/policy"), () =>
				HttpResponse.json({ error: "conflict" }, { status: 409 }),
			),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(await screen.findByRole("switch", { name: "SSO only" }));
		const callsBefore = gets.mock.calls.length;
		await user.click(
			await screen.findByRole("button", { name: "Turn on SSO only" }),
		);
		expect(
			await screen.findByText(
				"The sign-in policy changed in the meantime. Try again.",
			),
		).toBeInTheDocument();
		await waitFor(() =>
			expect(gets.mock.calls.length).toBeGreaterThan(callsBefore),
		);
	});

	it("confirm sends version and reason", async () => {
		stubPolicy();
		const put = vi.fn();
		server.use(
			http.put(apiUrl("/sso-providers/policy"), async ({ request }) => {
				put(await request.json());
				return HttpResponse.json({
					password_login: false,
					updated_at: 43,
					sso_admin_ready: true,
					password_only_users: 0,
				});
			}),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(await screen.findByRole("switch", { name: "SSO only" }));
		await user.type(await screen.findByLabelText("Reason (optional)"), "audit");
		await user.click(screen.getByRole("button", { name: "Turn on SSO only" }));
		await waitFor(() =>
			expect(put).toHaveBeenCalledWith({
				password_login: false,
				version: 42,
				reason: "audit",
			}),
		);
	});

	it("confirm without a reason omits it", async () => {
		stubPolicy({ updated_at: null });
		const put = vi.fn();
		server.use(
			http.put(apiUrl("/sso-providers/policy"), async ({ request }) => {
				put(await request.json());
				return HttpResponse.json({});
			}),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(await screen.findByRole("switch", { name: "SSO only" }));
		await user.click(
			await screen.findByRole("button", { name: "Turn on SSO only" }),
		);
		await waitFor(() =>
			expect(put).toHaveBeenCalledWith({
				password_login: false,
				version: null,
			}),
		);
	});

	it("turning password login back on skips the dialog", async () => {
		stubPolicy({ password_login: false, sso_admin_ready: false });
		const put = vi.fn();
		server.use(
			http.put(apiUrl("/sso-providers/policy"), async ({ request }) => {
				put(await request.json());
				return HttpResponse.json({});
			}),
		);
		const { user } = renderApp("/settings?tab=sso");
		const toggle = await screen.findByRole("switch", {
			name: "SSO only",
		});
		expect(toggle).toBeChecked();
		await user.click(toggle);
		await waitFor(() =>
			expect(put).toHaveBeenCalledWith({ password_login: true, version: 42 }),
		);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("shows last_admin copy on 409", async () => {
		stubPolicy({ password_login: false });
		server.use(
			http.put(apiUrl("/sso-providers/policy"), () =>
				HttpResponse.json({ error: "last_admin" }, { status: 409 }),
			),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(await screen.findByRole("switch", { name: "SSO only" }));
		expect(
			await screen.findByText("This would leave no admin able to sign in."),
		).toBeInTheDocument();
	});

	it("shows the generic copy for other errors in the dialog", async () => {
		stubPolicy();
		server.use(
			http.put(apiUrl("/sso-providers/policy"), () =>
				HttpResponse.json({ error: "boom" }, { status: 500 }),
			),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(await screen.findByRole("switch", { name: "SSO only" }));
		await user.click(
			await screen.findByRole("button", { name: "Turn on SSO only" }),
		);
		expect(
			await screen.findByText(
				"Could not update the sign-in policy. Try again.",
			),
		).toBeInTheDocument();
	});
});

describe("SsoPolicySwitch re-enable errors", () => {
	it("shows the error when re-enabling fails", async () => {
		stubPolicy({ password_login: false });
		server.use(
			http.put(apiUrl("/sso-providers/policy"), () =>
				HttpResponse.json({ error: "conflict" }, { status: 409 }),
			),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(await screen.findByRole("switch", { name: "SSO only" }));
		expect(
			await screen.findByText(
				"The sign-in policy changed in the meantime. Try again.",
			),
		).toBeInTheDocument();
	});
});
