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
	it("disabled with hint when no SSO admin", async () => {
		stubPolicy({ sso_admin_ready: false });
		renderApp("/settings?tab=sso");
		const toggle = await screen.findByRole("switch", {
			name: "Require SSO sign-in",
		});
		expect(toggle).toBeDisabled();
		expect(
			screen.getByText("At least one admin must sign in with SSO first."),
		).toBeInTheDocument();
	});

	it("confirm dialog shows count and self sign-out warning", async () => {
		stubPolicy();
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			await screen.findByRole("switch", { name: "Require SSO sign-in" }),
		);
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
		await user.click(
			await screen.findByRole("switch", { name: "Require SSO sign-in" }),
		);
		expect(
			await screen.findByText(
				"3 users without SSO will be signed out and their API tokens revoked.",
			),
		).toBeInTheDocument();
	});

	it("says no users lose access when every user can use SSO", async () => {
		stubPolicy({ password_only_users: 0, requester_keeps_access: true });
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			await screen.findByRole("switch", { name: "Require SSO sign-in" }),
		);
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
			screen.queryByRole("switch", { name: "Require SSO sign-in" }),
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
		await user.click(
			await screen.findByRole("switch", { name: "Require SSO sign-in" }),
		);
		const callsBefore = gets.mock.calls.length;
		await user.click(
			await screen.findByRole("button", { name: "Require SSO" }),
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
		await user.click(
			await screen.findByRole("switch", { name: "Require SSO sign-in" }),
		);
		await user.type(await screen.findByLabelText("Reason (optional)"), "audit");
		await user.click(screen.getByRole("button", { name: "Require SSO" }));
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
		await user.click(
			await screen.findByRole("switch", { name: "Require SSO sign-in" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Require SSO" }),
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
			name: "Require SSO sign-in",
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
		await user.click(
			await screen.findByRole("switch", { name: "Require SSO sign-in" }),
		);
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
		await user.click(
			await screen.findByRole("switch", { name: "Require SSO sign-in" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Require SSO" }),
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
		await user.click(
			await screen.findByRole("switch", { name: "Require SSO sign-in" }),
		);
		expect(
			await screen.findByText(
				"The sign-in policy changed in the meantime. Try again.",
			),
		).toBeInTheDocument();
	});
});
