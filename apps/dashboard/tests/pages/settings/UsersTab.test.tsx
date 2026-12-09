import { screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { renderApp } from "../../helpers/render";
import { apiUrl, server } from "../../helpers/server";

const op = {
	username: "op",
	role: "operator",
	created_at: 0,
	updated_at: 0,
	disabled_at: null,
	has_password: true,
};

const usersList = () =>
	server.use(
		http.get(apiUrl("/users"), () =>
			HttpResponse.json({ data: [op], next_cursor: null }),
		),
	);

describe("Settings › Users", () => {
	it("creates a user posting { username, role, password }", async () => {
		const created = vi.fn();
		usersList();
		server.use(
			http.post(apiUrl("/users"), async ({ request }) => {
				created(await request.json());
				return HttpResponse.json({}, { status: 201 });
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		expect(await screen.findByText("op")).toBeInTheDocument();
		await user.type(screen.getByLabelText("Username"), "newop");
		await user.type(
			screen.getByLabelText("Password"),
			"a-long-initial-password",
		);
		await user.click(screen.getByRole("button", { name: "Add user" }));
		await waitFor(() =>
			expect(created).toHaveBeenCalledWith({
				username: "newop",
				role: "viewer",
				password: "a-long-initial-password",
			}),
		);
	});

	it("normalizes a padded username but preserves a padded password on create", async () => {
		const created = vi.fn();
		usersList();
		server.use(
			http.post(apiUrl("/users"), async ({ request }) => {
				created(await request.json());
				return HttpResponse.json({}, { status: 201 });
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		expect(await screen.findByText("op")).toBeInTheDocument();
		await user.type(screen.getByLabelText("Username"), "  NewOp  ");
		await user.type(
			screen.getByLabelText("Password"),
			"  secret-with-spaces  ",
		);
		await user.click(screen.getByRole("button", { name: "Add user" }));
		await waitFor(() =>
			expect(created).toHaveBeenCalledWith({
				username: "newop",
				role: "viewer",
				password: "  secret-with-spaces  ",
			}),
		);
	});

	it("resets a password via POST /users/:username/password", async () => {
		const reset = vi.fn();
		usersList();
		server.use(
			http.post(apiUrl("/users/op/password"), async ({ request }) => {
				reset(await request.json());
				return new HttpResponse(null, { status: 204 });
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Reset password for op" }),
		);
		await user.type(
			await screen.findByLabelText("New password"),
			"a-long-reset-password",
		);
		await user.click(screen.getByRole("button", { name: "Reset password" }));
		await waitFor(() =>
			expect(reset).toHaveBeenCalledWith({
				password: "a-long-reset-password",
			}),
		);
	});

	it("preserves leading/trailing spaces when resetting a password", async () => {
		const reset = vi.fn();
		usersList();
		server.use(
			http.post(apiUrl("/users/op/password"), async ({ request }) => {
				reset(await request.json());
				return new HttpResponse(null, { status: 204 });
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Reset password for op" }),
		);
		await user.type(
			await screen.findByLabelText("New password"),
			"  secret-with-spaces  ",
		);
		await user.click(screen.getByRole("button", { name: "Reset password" }));
		await waitFor(() =>
			expect(reset).toHaveBeenCalledWith({
				password: "  secret-with-spaces  ",
			}),
		);
	});

	it("lists API tokens without secrets and reveals a new hf_ token once", async () => {
		const created = vi.fn();
		usersList();
		server.use(
			http.get(apiUrl("/users/op/tokens"), () =>
				HttpResponse.json({
					data: [
						{
							id: "tok_1",
							username: "op",
							name: "smoke",
							created_at: 1,
							expires_at: null,
							last_used_at: null,
							revoked_at: null,
						},
					],
				}),
			),
			http.post(apiUrl("/users/op/tokens"), async ({ request }) => {
				created(await request.json());
				return HttpResponse.json(
					{
						id: "tok_2",
						username: "op",
						name: "bench",
						created_at: 2,
						expires_at: null,
						last_used_at: null,
						revoked_at: null,
						token: "hf_new-secret-value",
					},
					{ status: 201 },
				);
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "API tokens for op" }),
		);
		expect(await screen.findByText("smoke")).toBeInTheDocument();
		expect(screen.queryByText(/hf_/)).not.toBeInTheDocument();
		await user.type(await screen.findByLabelText("Token name"), "bench");
		await user.click(screen.getByRole("button", { name: "Create token" }));
		await waitFor(() =>
			expect(created).toHaveBeenCalledWith({ name: "bench" }),
		);
		expect(await screen.findByText("hf_new-secret-value")).toBeInTheDocument();
		expect(
			screen.getByLabelText("I have stored this secret"),
		).toBeInTheDocument();
	});

	it("revokes a token only after confirm, then refetches the list", async () => {
		let listCalls = 0;
		const revoked = vi.fn();
		usersList();
		server.use(
			http.get(apiUrl("/users/op/tokens"), () => {
				listCalls++;
				return HttpResponse.json({ data: [] });
			}),
			http.post(apiUrl("/users/op/tokens/tok_1/revoke"), () => {
				revoked();
				return new HttpResponse(null, { status: 204 });
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "API tokens for op" }),
		);
		expect(await screen.findByText("No API tokens yet.")).toBeInTheDocument();
		expect(listCalls).toBe(1);
		server.use(
			http.get(apiUrl("/users/op/tokens"), () => {
				listCalls++;
				return HttpResponse.json({
					data: [
						{
							id: "tok_1",
							username: "op",
							name: "smoke",
							created_at: 1,
							expires_at: null,
							last_used_at: null,
							revoked_at: null,
						},
					],
				});
			}),
		);
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		await user.click(
			await screen.findByRole("button", { name: "Revoke token smoke" }),
		);
		expect(
			await screen.findByRole("button", { name: "Revoke" }),
		).toBeInTheDocument();
		expect(revoked).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Revoke" }));
		await waitFor(() => expect(revoked).toHaveBeenCalled());
		await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(3));
	});

	it("keeps the revoke confirm open and shows the error when revoke fails", async () => {
		usersList();
		server.use(
			http.get(apiUrl("/users/op/tokens"), () =>
				HttpResponse.json({
					data: [
						{
							id: "tok_1",
							username: "op",
							name: "smoke",
							created_at: 1,
							expires_at: null,
							last_used_at: null,
							revoked_at: null,
						},
					],
				}),
			),
			http.post(apiUrl("/users/op/tokens/tok_1/revoke"), () =>
				HttpResponse.json({ error: "internal" }, { status: 500 }),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "API tokens for op" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Revoke token smoke" }),
		);
		await user.click(await screen.findByRole("button", { name: "Revoke" }));
		expect(await screen.findByText("internal")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Revoke" })).toBeInTheDocument();
	});

	it("surfaces a create conflict inline without clearing the form", async () => {
		usersList();
		server.use(
			http.post(apiUrl("/users"), () =>
				HttpResponse.json(
					{ error: "conflict", reason: "username is taken" },
					{ status: 409 },
				),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		expect(await screen.findByText("op")).toBeInTheDocument();
		await user.type(screen.getByLabelText("Username"), "op");
		await user.type(
			screen.getByLabelText("Password"),
			"a-long-initial-password",
		);
		await user.click(screen.getByRole("button", { name: "Add user" }));
		expect(await screen.findByText(/conflict/)).toBeInTheDocument();
		expect(screen.getByLabelText("Username")).toHaveValue("op");
	});

	it("keeps the role confirm open and shows the error when the server rejects it", async () => {
		usersList();
		server.use(
			http.patch(apiUrl("/users/op"), () =>
				HttpResponse.json(
					{ error: "conflict", reason: "cannot demote the last admin" },
					{ status: 409 },
				),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		expect(await screen.findByText("op")).toBeInTheDocument();
		await user.click(screen.getByRole("combobox", { name: "Role of op" }));
		await user.click(screen.getByRole("option", { name: "admin" }));
		expect(
			await screen.findByRole("heading", { name: "Change op to admin?" }),
		).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Change role" }));
		expect(await screen.findByText(/last admin/)).toBeInTheDocument();
		expect(
			screen.getByRole("heading", { name: "Change op to admin?" }),
		).toBeInTheDocument();
	});

	it("keeps the disable confirm open on a last-admin conflict", async () => {
		usersList();
		server.use(
			http.patch(apiUrl("/users/op"), () =>
				HttpResponse.json(
					{ error: "conflict", reason: "cannot disable the last admin" },
					{ status: 409 },
				),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(await screen.findByRole("button", { name: "Disable op" }));
		await user.click(await screen.findByRole("button", { name: "Disable" }));
		expect(await screen.findByText(/last admin/)).toBeInTheDocument();
		expect(
			screen.getByRole("heading", { name: "Disable op?" }),
		).toBeInTheDocument();
	});

	it("shows a reset conflict inline and clears the secret on close", async () => {
		usersList();
		server.use(
			http.post(apiUrl("/users/op/password"), () =>
				HttpResponse.json(
					{ error: "conflict", reason: "reset is locked right now" },
					{ status: 409 },
				),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Reset password for op" }),
		);
		await user.type(
			await screen.findByLabelText("New password"),
			"a-long-reset-password",
		);
		await user.click(screen.getByRole("button", { name: "Reset password" }));
		expect(await screen.findByText(/locked/)).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		await user.click(
			await screen.findByRole("button", { name: "Discard changes" }),
		);
		await waitFor(() =>
			expect(
				screen.queryByRole("heading", { name: "Reset password for op" }),
			).not.toBeInTheDocument(),
		);
		await user.click(
			await screen.findByRole("button", { name: "Reset password for op" }),
		);
		expect(screen.getByLabelText("New password")).toHaveValue("");
		expect(screen.queryByText(/locked/)).not.toBeInTheDocument();
	});

	it("shows Active and Disabled badges and offers only API tokens on the own row", async () => {
		server.use(
			http.get(apiUrl("/users"), () =>
				HttpResponse.json({
					data: [
						{
							username: "admin@example.com",
							role: "admin",
							created_at: 0,
							updated_at: 0,
							disabled_at: null,
							has_password: true,
						},
						{
							...op,
							username: "gone",
							disabled_at: 5,
						},
					],
					next_cursor: null,
				}),
			),
		);
		renderApp("/settings?tab=users");
		expect(await screen.findByText("gone")).toBeInTheDocument();
		expect(screen.getByText("Active")).toBeInTheDocument();
		expect(screen.getByText("Disabled")).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Disable admin@example.com" }),
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole("button", {
				name: "Reset password for admin@example.com",
			}),
		).not.toBeInTheDocument();
		expect(
			screen.getByRole("button", {
				name: "API tokens for admin@example.com",
			}),
		).toBeInTheDocument();
	});

	it("prompts before discarding a dirty create form on navigation", async () => {
		usersList();
		const { user, router } = renderApp("/settings?tab=users");
		expect(await screen.findByText("op")).toBeInTheDocument();
		await user.type(screen.getByLabelText("Username"), "newop");
		await user.click(screen.getByRole("link", { name: "Projects" }));
		expect(
			await screen.findByRole("heading", {
				name: "Discard unsaved changes?",
			}),
		).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Discard changes" }));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/projects"),
		);
	});
	it("creates a user with the role chosen in the add form", async () => {
		const created = vi.fn();
		usersList();
		server.use(
			http.post(apiUrl("/users"), async ({ request }) => {
				created(await request.json());
				return HttpResponse.json({}, { status: 201 });
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		expect(await screen.findByText("op")).toBeInTheDocument();
		await user.type(screen.getByLabelText("Username"), "boss");
		await user.type(screen.getByLabelText("Password"), "a-long-boss-password");
		await user.click(screen.getByRole("combobox", { name: "Role" }));
		await user.click(await screen.findByRole("option", { name: "admin" }));
		await user.click(screen.getByRole("button", { name: "Add user" }));
		await waitFor(() =>
			expect(created).toHaveBeenCalledWith({
				username: "boss",
				role: "admin",
				password: "a-long-boss-password",
			}),
		);
		await waitFor(() =>
			expect(screen.getByLabelText("Username")).toHaveValue(""),
		);
	});

	it("re-enables a disabled user with the typed reason", async () => {
		const patched = vi.fn();
		server.use(
			http.get(apiUrl("/users"), () =>
				HttpResponse.json({
					data: [{ ...op, disabled_at: 5 }],
					next_cursor: null,
				}),
			),
			http.patch(apiUrl("/users/op"), async ({ request }) => {
				patched(await request.json());
				return HttpResponse.json({});
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(await screen.findByRole("button", { name: "Enable op" }));
		expect(
			await screen.findByRole("heading", { name: "Enable op?" }),
		).toBeInTheDocument();
		await user.type(
			screen.getByLabelText("Reason (optional)"),
			"back from leave",
		);
		await user.click(screen.getByRole("button", { name: "Enable" }));
		await waitFor(() =>
			expect(patched).toHaveBeenCalledWith({
				disabled: false,
				reason: "back from leave",
			}),
		);
		await waitFor(() =>
			expect(
				screen.queryByRole("heading", { name: "Enable op?" }),
			).not.toBeInTheDocument(),
		);
	});

	it("confirms a successful reset and closes without a discard prompt", async () => {
		usersList();
		server.use(
			http.post(
				apiUrl("/users/op/password"),
				() => new HttpResponse(null, { status: 204 }),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Reset password for op" }),
		);
		await user.type(
			await screen.findByLabelText("New password"),
			"a-long-reset-password",
		);
		await user.click(screen.getByRole("button", { name: "Reset password" }));
		expect(
			await screen.findByText(/op was signed out everywhere/),
		).toBeInTheDocument();
		await user.click(screen.getAllByRole("button", { name: "Close" })[0]);
		await waitFor(() =>
			expect(
				screen.queryByRole("heading", { name: "Reset password for op" }),
			).not.toBeInTheDocument(),
		);
		expect(
			screen.queryByRole("heading", { name: "Discard unsaved changes?" }),
		).not.toBeInTheDocument();
	});

	it("closes the clean reset and token dialogs with Escape", async () => {
		usersList();
		server.use(
			http.get(apiUrl("/users/op/tokens"), () =>
				HttpResponse.json({ data: [] }),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Reset password for op" }),
		);
		await screen.findByRole("heading", { name: "Reset password for op" });
		await user.keyboard("{Escape}");
		await waitFor(() =>
			expect(
				screen.queryByRole("heading", { name: "Reset password for op" }),
			).not.toBeInTheDocument(),
		);
		await user.click(screen.getByRole("button", { name: "API tokens for op" }));
		await screen.findByRole("dialog", { name: "API tokens for op" });
		await user.keyboard("{Escape}");
		await waitFor(() =>
			expect(
				screen.queryByRole("dialog", { name: "API tokens for op" }),
			).not.toBeInTheDocument(),
		);
	});
});

describe("Settings › Users SSO bindings", () => {
	it("requires a password and has no SSO email field", async () => {
		server.use(
			http.get(apiUrl("/users"), () =>
				HttpResponse.json({ data: [], next_cursor: null }),
			),
		);
		renderApp("/settings?tab=users");
		expect(await screen.findByLabelText("Username")).toBeInTheDocument();
		expect(screen.getByLabelText("Password")).toBeInTheDocument();
		expect(screen.queryByLabelText("SSO email")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Add user" })).toBeDisabled();
	});

	it("shows SSO binding and unlinks with confirmation", async () => {
		const unlinked = { id: "1" };
		server.use(
			http.get(apiUrl("/users"), () =>
				HttpResponse.json({
					data: [
						{
							username: "bound@x.io",
							role: "viewer",
							created_at: 0,
							updated_at: 0,
							disabled_at: null,
							has_password: false,
							sso: {
								provider_id: "ssp_1",
								provider_name: "Acme",
								email: "bound@x.io",
							},
						},
						{
							username: "plain@x.io",
							role: "viewer",
							created_at: 0,
							updated_at: 0,
							disabled_at: null,
							has_password: true,
							sso: null,
						},
					],
					next_cursor: null,
				}),
			),
			http.post(apiUrl("/users/bound@x.io/sso/unlink"), () => {
				Object.assign(unlinked, { called: true });
				return HttpResponse.json({}, { status: 200 });
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		expect(
			await screen.findByText("SSO · Acme · bound@x.io"),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Unlink SSO for plain@x.io" }),
		).not.toBeInTheDocument();
		await user.click(
			await screen.findByRole("button", { name: "Unlink SSO for bound@x.io" }),
		);
		expect(
			await screen.findByText(/Unlink SSO for bound@x.io/),
		).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Unlink" }));
		await waitFor(() =>
			expect((unlinked as { called?: boolean }).called).toBe(true),
		);
	});

	it("shows last_admin copy when unlink would remove the last admin", async () => {
		server.use(
			http.get(apiUrl("/users"), () =>
				HttpResponse.json({
					data: [
						{
							username: "sole@x.io",
							role: "admin",
							created_at: 0,
							updated_at: 0,
							disabled_at: null,
							has_password: false,
							sso: {
								provider_id: "ssp_1",
								provider_name: "Acme",
								email: "sole@x.io",
							},
						},
					],
					next_cursor: null,
				}),
			),
			http.post(apiUrl("/users/sole@x.io/sso/unlink"), () =>
				HttpResponse.json({ error: "last_admin" }, { status: 409 }),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Unlink SSO for sole@x.io" }),
		);
		await user.click(await screen.findByRole("button", { name: "Unlink" }));
		expect(
			await screen.findByText("This would leave no admin able to sign in."),
		).toBeInTheDocument();
	});

	it("shows a generic error when unlink fails", async () => {
		server.use(
			http.get(apiUrl("/users"), () =>
				HttpResponse.json({
					data: [
						{
							username: "err@x.io",
							role: "viewer",
							created_at: 0,
							updated_at: 0,
							disabled_at: null,
							has_password: false,
							sso: {
								provider_id: "ssp_1",
								provider_name: "Acme",
								email: "err@x.io",
							},
						},
					],
					next_cursor: null,
				}),
			),
			http.post(apiUrl("/users/err@x.io/sso/unlink"), () =>
				HttpResponse.json({ error: "internal" }, { status: 500 }),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Unlink SSO for err@x.io" }),
		);
		await user.click(await screen.findByRole("button", { name: "Unlink" }));
		expect(
			await screen.findByText("Could not unlink SSO. Try again."),
		).toBeInTheDocument();
		expect(screen.queryByText("internal")).not.toBeInTheDocument();
	});

	it("sends one unlink request on double-click", async () => {
		let calls = 0;
		server.use(
			http.get(apiUrl("/users"), () =>
				HttpResponse.json({
					data: [
						{
							username: "dbl@x.io",
							role: "viewer",
							created_at: 0,
							updated_at: 0,
							disabled_at: null,
							has_password: false,
							sso: {
								provider_id: "ssp_1",
								provider_name: "Acme",
								email: "dbl@x.io",
							},
						},
					],
					next_cursor: null,
				}),
			),
			http.post(apiUrl("/users/dbl@x.io/sso/unlink"), async () => {
				calls++;
				await new Promise((r) => setTimeout(r, 50));
				return HttpResponse.json({ error: "internal" }, { status: 500 });
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Unlink SSO for dbl@x.io" }),
		);
		const unlinkButton = await screen.findByRole("button", { name: "Unlink" });
		await user.dblClick(unlinkButton);
		expect(unlinkButton).toBeDisabled();
		await waitFor(() => expect(unlinkButton).toBeEnabled());
		expect(calls).toBe(1);
	});

	it("clears the unlink error when the dialog is reopened", async () => {
		server.use(
			http.get(apiUrl("/users"), () =>
				HttpResponse.json({
					data: [
						{
							username: "re@x.io",
							role: "admin",
							created_at: 0,
							updated_at: 0,
							disabled_at: null,
							has_password: false,
							sso: {
								provider_id: "ssp_1",
								provider_name: "Acme",
								email: "re@x.io",
							},
						},
					],
					next_cursor: null,
				}),
			),
			http.post(apiUrl("/users/re@x.io/sso/unlink"), () =>
				HttpResponse.json({ error: "last_admin" }, { status: 409 }),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Unlink SSO for re@x.io" }),
		);
		await user.click(await screen.findByRole("button", { name: "Unlink" }));
		await screen.findByText("This would leave no admin able to sign in.");
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		await waitFor(() =>
			expect(
				screen.queryByText(/Unlink SSO for re@x.io\?/),
			).not.toBeInTheDocument(),
		);
		await user.click(
			await screen.findByRole("button", { name: "Unlink SSO for re@x.io" }),
		);
		await screen.findByText(/Unlink SSO for re@x.io\?/);
		expect(
			screen.queryByText("This would leave no admin able to sign in."),
		).not.toBeInTheDocument();
	});

	it("cancels unlink without calling the API", async () => {
		const unlinked = vi.fn();
		server.use(
			http.get(apiUrl("/users"), () =>
				HttpResponse.json({
					data: [
						{
							username: "c@x.io",
							role: "viewer",
							created_at: 0,
							updated_at: 0,
							disabled_at: null,
							has_password: false,
							sso: {
								provider_id: "ssp_1",
								provider_name: "Acme",
								email: "c@x.io",
							},
						},
					],
					next_cursor: null,
				}),
			),
			http.post(apiUrl("/users/c@x.io/sso/unlink"), () => {
				unlinked();
				return HttpResponse.json({}, { status: 200 });
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Unlink SSO for c@x.io" }),
		);
		await user.click(await screen.findByRole("button", { name: "Cancel" }));
		expect(unlinked).not.toHaveBeenCalled();
		expect(
			screen.queryByText(/Unlink SSO for c@x.io\?/),
		).not.toBeInTheDocument();
	});

	it("closes the unlink dialog with Escape", async () => {
		server.use(
			http.get(apiUrl("/users"), () =>
				HttpResponse.json({
					data: [
						{
							username: "e@x.io",
							role: "viewer",
							created_at: 0,
							updated_at: 0,
							disabled_at: null,
							has_password: false,
							sso: {
								provider_id: "ssp_1",
								provider_name: "Acme",
								email: "e@x.io",
							},
						},
					],
					next_cursor: null,
				}),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Unlink SSO for e@x.io" }),
		);
		await screen.findByText(/Unlink SSO for e@x.io\?/);
		await user.keyboard("{Escape}");
		await waitFor(() =>
			expect(
				screen.queryByText(/Unlink SSO for e@x.io\?/),
			).not.toBeInTheDocument(),
		);
	});
});
