import { screen, waitFor, within } from "@testing-library/react";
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

	it("creates a user with only an SSO email", async () => {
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
		await user.type(screen.getByLabelText("Username"), "ssoonly");
		await user.type(screen.getByLabelText("SSO email"), "SSO@X.io");
		await user.click(screen.getByRole("button", { name: "Add user" }));
		await waitFor(() =>
			expect(created).toHaveBeenCalledWith({
				username: "ssoonly",
				role: "viewer",
				sso_email: "sso@x.io",
			}),
		);
	});

	it("blocks the add-user submit when both password and SSO email are empty", async () => {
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
		expect(screen.getByRole("button", { name: "Add user" })).toBeDisabled();
		await user.type(screen.getByLabelText("Password"), "x");
		await user.clear(screen.getByLabelText("Password"));
		expect(screen.getByRole("button", { name: "Add user" })).toBeDisabled();
		expect(created).not.toHaveBeenCalled();
	});

	it("shows linked and pending SSO badges", async () => {
		server.use(
			http.get(apiUrl("/users"), () =>
				HttpResponse.json({
					data: [
						{
							...op,
							username: "linked",
							sso_email: "linked@x.io",
							sso_linked: true,
						},
						{
							...op,
							username: "pending",
							sso_email: "pending@x.io",
							sso_linked: false,
						},
						{ ...op, username: "plain" },
					],
					next_cursor: null,
				}),
			),
		);
		renderApp("/settings?tab=users");
		expect(
			await screen.findByText("SSO · linked@x.io · linked"),
		).toBeInTheDocument();
		expect(
			screen.getByText("SSO · pending@x.io · pending first sign-in"),
		).toBeInTheDocument();
		expect(screen.getAllByText(/SSO · /)).toHaveLength(2);
	});

	it("edits SSO access with a sign-out warning", async () => {
		const patched = vi.fn();
		usersList();
		server.use(
			http.patch(apiUrl("/users/op"), async ({ request }) => {
				patched(await request.json());
				return HttpResponse.json({ ...op, sso_email: "op@x.io" });
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Edit SSO access for op" }),
		);
		expect(
			await screen.findByRole("heading", { name: "Edit SSO access for op" }),
		).toBeInTheDocument();
		expect(
			screen.getByText(
				/signs the user out everywhere and revokes their API tokens/,
			),
		).toBeInTheDocument();
		const dialog = await screen.findByRole("dialog", {
			name: "Edit SSO access for op",
		});
		await user.type(within(dialog).getByLabelText("SSO email"), "op@x.io");
		await user.click(
			within(dialog).getByRole("button", { name: "Save SSO access" }),
		);
		await waitFor(() =>
			expect(patched).toHaveBeenCalledWith({ sso_email: "op@x.io" }),
		);
		await waitFor(() =>
			expect(
				screen.queryByRole("heading", { name: "Edit SSO access for op" }),
			).not.toBeInTheDocument(),
		);
	});

	it("maps sso_email_taken to its message inside the dialog", async () => {
		usersList();
		server.use(
			http.patch(apiUrl("/users/op"), () =>
				HttpResponse.json({ error: "sso_email_taken" }, { status: 409 }),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Edit SSO access for op" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Edit SSO access for op",
		});
		await user.type(within(dialog).getByLabelText("SSO email"), "taken@x.io");
		await user.click(
			within(dialog).getByRole("button", { name: "Save SSO access" }),
		);
		expect(
			await within(dialog).findByText(
				"Another user already uses this SSO email.",
			),
		).toBeInTheDocument();
		expect(
			screen.getAllByText("Another user already uses this SSO email."),
		).toHaveLength(1);
	});

	it("keeps client and server errors separate in the SSO dialog", async () => {
		const patched = vi.fn();
		usersList();
		server.use(
			http.patch(apiUrl("/users/op"), async ({ request }) => {
				patched(await request.json());
				return HttpResponse.json({ error: "sso_email_taken" }, { status: 409 });
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Edit SSO access for op" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Edit SSO access for op",
		});
		const field = within(dialog).getByLabelText("SSO email");
		await user.type(field, "not-an-email");
		await user.click(
			within(dialog).getByRole("button", { name: "Save SSO access" }),
		);
		expect(
			await within(dialog).findByText("Enter a valid email address."),
		).toBeInTheDocument();
		expect(patched).not.toHaveBeenCalled();
		await user.clear(field);
		await user.type(field, "taken@x.io");
		await user.click(
			within(dialog).getByRole("button", { name: "Save SSO access" }),
		);
		expect(
			await within(dialog).findByText(
				"Another user already uses this SSO email.",
			),
		).toBeInTheDocument();
		expect(
			within(dialog).queryByText("Enter a valid email address."),
		).not.toBeInTheDocument();
	});

	it("sends one SSO update when confirm is clicked twice while pending", async () => {
		let posted = 0;
		let release!: (value: Response) => void;
		usersList();
		server.use(
			http.patch(
				apiUrl("/users/op"),
				() =>
					new Promise<Response>((resolve) => {
						posted++;
						release = resolve;
					}),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Edit SSO access for op" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Edit SSO access for op",
		});
		await user.type(within(dialog).getByLabelText("SSO email"), "op@x.io");
		const save = within(dialog).getByRole("button", {
			name: "Save SSO access",
		});
		await user.click(save);
		await waitFor(() => expect(save).toBeDisabled());
		await user.click(save);
		release(HttpResponse.json({ ...op, sso_email: "op@x.io" }));
		await waitFor(() =>
			expect(
				screen.queryByRole("heading", { name: "Edit SSO access for op" }),
			).not.toBeInTheDocument(),
		);
		expect(posted).toBe(1);
	});

	it("refetches the user list instead of resending after a network failure", async () => {
		let patches = 0;
		let gets = 0;
		server.use(
			http.get(apiUrl("/users"), () => {
				gets++;
				return HttpResponse.json({ data: [op], next_cursor: null });
			}),
			http.patch(apiUrl("/users/op"), () => {
				patches++;
				return HttpResponse.error();
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Edit SSO access for op" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Edit SSO access for op",
		});
		await user.type(within(dialog).getByLabelText("SSO email"), "op@x.io");
		await user.click(
			within(dialog).getByRole("button", { name: "Save SSO access" }),
		);
		expect(
			await within(dialog).findByText("Something went wrong."),
		).toBeInTheDocument();
		const getsBefore = gets;
		await user.click(
			within(dialog).getByRole("button", { name: "Reload list" }),
		);
		await waitFor(() => expect(gets).toBeGreaterThan(getsBefore));
		expect(patches).toBe(1);
		await waitFor(() =>
			expect(
				screen.queryByRole("heading", { name: "Edit SSO access for op" }),
			).not.toBeInTheDocument(),
		);
	});

	it("clears the SSO dialog field and errors on reopen", async () => {
		usersList();
		server.use(
			http.patch(apiUrl("/users/op"), () =>
				HttpResponse.json({ error: "sso_email_taken" }, { status: 409 }),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Edit SSO access for op" }),
		);
		const first = await screen.findByRole("dialog", {
			name: "Edit SSO access for op",
		});
		await user.type(within(first).getByLabelText("SSO email"), "bad-value");
		await user.click(
			within(first).getByRole("button", { name: "Save SSO access" }),
		);
		expect(
			await within(first).findByText("Enter a valid email address."),
		).toBeInTheDocument();
		await user.click(within(first).getByRole("button", { name: "Cancel" }));
		await user.click(
			await screen.findByRole("button", { name: "Edit SSO access for op" }),
		);
		const second = await screen.findByRole("dialog", {
			name: "Edit SSO access for op",
		});
		expect(within(second).getByLabelText("SSO email")).toHaveValue("");
		expect(
			within(second).queryByText("Enter a valid email address."),
		).not.toBeInTheDocument();
		expect(
			within(second).queryByText("Another user already uses this SSO email."),
		).not.toBeInTheDocument();
	});

	it("refuses to save an empty SSO email and points to the remove action", async () => {
		const patched = vi.fn();
		usersList();
		server.use(
			http.patch(apiUrl("/users/op"), async ({ request }) => {
				patched(await request.json());
				return HttpResponse.json({ ...op, sso_email: null });
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Edit SSO access for op" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Edit SSO access for op",
		});
		expect(
			within(dialog).queryByRole("button", { name: "Remove SSO access" }),
		).not.toBeInTheDocument();
		await user.click(
			within(dialog).getByRole("button", { name: "Save SSO access" }),
		);
		expect(
			await within(dialog).findByText("Enter a valid email address."),
		).toBeInTheDocument();
		expect(patched).not.toHaveBeenCalled();
	});

	it("prefills the current SSO email and removes access only through the remove action", async () => {
		const patched = vi.fn();
		const withSso = { ...op, sso_email: "op@x.io", sso_linked: true };
		server.use(
			http.get(apiUrl("/users"), () =>
				HttpResponse.json({ data: [withSso], next_cursor: null }),
			),
			http.patch(apiUrl("/users/op"), async ({ request }) => {
				patched(await request.json());
				return HttpResponse.json({ ...op, sso_email: null });
			}),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Edit SSO access for op" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Edit SSO access for op",
		});
		const field = within(dialog).getByLabelText("SSO email");
		expect(field).toHaveValue("op@x.io");
		await user.clear(field);
		await user.type(field, "draft@x.io");
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await user.click(
			await screen.findByRole("button", { name: "Edit SSO access for op" }),
		);
		const reopened = await screen.findByRole("dialog", {
			name: "Edit SSO access for op",
		});
		expect(within(reopened).getByLabelText("SSO email")).toHaveValue("op@x.io");
		await user.click(
			within(reopened).getByRole("button", { name: "Remove SSO access" }),
		);
		await waitFor(() =>
			expect(patched).toHaveBeenCalledWith({ sso_email: null }),
		);
		expect(patched).toHaveBeenCalledTimes(1);
	});

	it("shows last_admin errors inside the SSO dialog", async () => {
		usersList();
		server.use(
			http.patch(apiUrl("/users/op"), () =>
				HttpResponse.json({ error: "last_admin" }, { status: 409 }),
			),
		);
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Edit SSO access for op" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Edit SSO access for op",
		});
		await user.type(within(dialog).getByLabelText("SSO email"), "op@x.io");
		await user.click(
			within(dialog).getByRole("button", { name: "Save SSO access" }),
		);
		expect(await within(dialog).findByText("last_admin")).toBeInTheDocument();
	});

	it("closes the SSO dialog with Escape", async () => {
		usersList();
		const { user } = renderApp("/settings?tab=users");
		await user.click(
			await screen.findByRole("button", { name: "Edit SSO access for op" }),
		);
		await screen.findByRole("dialog", { name: "Edit SSO access for op" });
		await user.keyboard("{Escape}");
		await waitFor(() =>
			expect(
				screen.queryByRole("heading", { name: "Edit SSO access for op" }),
			).not.toBeInTheDocument(),
		);
	});
});
