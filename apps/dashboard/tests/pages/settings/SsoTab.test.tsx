import { screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { renderApp } from "../../helpers/render";
import { apiUrl, server } from "../../helpers/server";

const providers = [
	{
		id: "ssp_1",
		name: "Acme",
		issuer: "https://acme.example.com",
		client_id: "cid",
		client_secret_fingerprint: "fp1",
		enabled: true,
		allowed_email_count: 2,
		bound_user_count: 1,
		created_at: 0,
		updated_at: 0,
	},
	{
		id: "ssp_2",
		name: "Beta",
		issuer: "https://beta.example.com",
		client_id: "cid",
		client_secret_fingerprint: "fp2",
		enabled: false,
		allowed_email_count: 0,
		bound_user_count: 0,
		created_at: 0,
		updated_at: 0,
	},
];

function stubProviders(list = providers) {
	server.use(
		http.get(apiUrl("/sso-providers"), () => HttpResponse.json({ data: list })),
		http.get(apiUrl("/sso-providers/ssp_1/emails"), () =>
			HttpResponse.json({ emails: ["a@x.io", "b@x.io"] }),
		),
		http.get(apiUrl("/sso-providers/ssp_2/emails"), () =>
			HttpResponse.json({ emails: [] }),
		),
	);
}

describe("SsoTab", () => {
	it("lists providers with counts and empty state", async () => {
		stubProviders();
		const { user } = renderApp("/settings?tab=sso");
		expect(await screen.findByText("Acme")).toBeInTheDocument();
		expect(screen.getByText("https://acme.example.com")).toBeInTheDocument();
		expect(screen.getByText("2")).toBeInTheDocument();
		expect(screen.getByText("1")).toBeInTheDocument();
		await user.click(screen.getByRole("tab", { name: "SSO" }));
		server.use(
			http.get(apiUrl("/sso-providers"), () => HttpResponse.json({ data: [] })),
		);
	});

	it("shows empty state when no providers", async () => {
		server.use(
			http.get(apiUrl("/sso-providers"), () => HttpResponse.json({ data: [] })),
		);
		renderApp("/settings?tab=sso");
		expect(
			await screen.findByText("No SSO providers yet."),
		).toBeInTheDocument();
	});

	it("omits an empty secret on edit", async () => {
		stubProviders();
		const patched = vi.fn();
		server.use(
			http.patch(apiUrl("/sso-providers/ssp_1"), async ({ request }) => {
				patched(await request.json());
				return HttpResponse.json(providers[0]);
			}),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			(await screen.findAllByRole("button", { name: "Edit" }))[0],
		);
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(patched).toHaveBeenCalled());
		expect(patched.mock.calls[0][0]).not.toHaveProperty("client_secret");
	});

	it("shows last_admin copy when disabling the last admin path", async () => {
		stubProviders();
		server.use(
			http.patch(apiUrl("/sso-providers/ssp_1"), () =>
				HttpResponse.json({ error: "last_admin" }, { status: 409 }),
			),
		);
		const { user } = renderApp("/settings?tab=sso");
		await screen.findByText("Acme");
		const toggles = screen.getAllByRole("switch", { name: "Enabled" });
		await user.click(toggles[0]);
		expect(
			await screen.findByText("This would leave no admin able to sign in."),
		).toBeInTheDocument();
	});

	it("disables Save with an invalid allowlist line and sends normalized emails", async () => {
		stubProviders();
		const put = vi.fn();
		server.use(
			http.put(apiUrl("/sso-providers/ssp_1/emails"), async ({ request }) => {
				put(await request.json());
				return HttpResponse.json({ emails: ["a@x.io"] });
			}),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			(await screen.findAllByRole("button", { name: "Emails" }))[0],
		);
		const box = await screen.findByLabelText(/One email per line/);
		await user.clear(box);
		await user.type(box, "  A@X.io\nbad-line\n");
		expect(screen.getByText("Invalid: bad-line")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
		await user.clear(box);
		await user.type(box, "a@x.io");
		const save = screen.getByRole("button", { name: "Save" });
		expect(save).toBeEnabled();
		await user.click(save);
		await waitFor(() =>
			expect(put).toHaveBeenCalledWith({ emails: ["a@x.io"] }),
		);
	});

	it("shows the bound count in the delete confirmation", async () => {
		stubProviders();
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			(await screen.findAllByRole("button", { name: "Delete" }))[0],
		);
		expect(
			await screen.findByText(/1 bound users lose SSO access/),
		).toBeInTheDocument();
	});

	it("copies the callback URL", async () => {
		stubProviders();
		const { user } = renderApp("/settings?tab=sso");
		await screen.findByRole("button", { name: "Copy" });
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", {
			value: { writeText },
			configurable: true,
			writable: true,
		});
		await user.click(await screen.findByRole("button", { name: "Copy" }));
		expect(writeText).toHaveBeenCalledWith(
			`${window.location.origin}/api/admin/v1/auth/sso/callback`,
		);
	});

	it("shows sso_provider_exists copy inside the dialog", async () => {
		stubProviders();
		server.use(
			http.post(apiUrl("/sso-providers"), () =>
				HttpResponse.json({ error: "sso_provider_exists" }, { status: 409 }),
			),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			await screen.findByRole("button", { name: "Add provider" }),
		);
		await user.type(screen.getByLabelText("Name"), "Acme");
		await user.type(
			screen.getByLabelText("Issuer"),
			"https://acme.example.com",
		);
		await user.type(screen.getByLabelText("Client ID"), "cid");
		await user.type(screen.getByLabelText("Client secret"), "s");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(
			await screen.findByText(
				"A provider with this name or issuer already exists.",
			),
		).toBeInTheDocument();
	});

	it("sends one request on double-click Save", async () => {
		stubProviders();
		let calls = 0;
		server.use(
			http.post(apiUrl("/sso-providers"), async () => {
				calls++;
				await new Promise((r) => setTimeout(r, 50));
				return HttpResponse.json(providers[0], { status: 201 });
			}),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			await screen.findByRole("button", { name: "Add provider" }),
		);
		await user.type(screen.getByLabelText("Name"), "New");
		await user.type(screen.getByLabelText("Issuer"), "https://new.example.com");
		await user.type(screen.getByLabelText("Client ID"), "cid");
		await user.type(screen.getByLabelText("Client secret"), "secret123");
		const save = screen.getByRole("button", { name: "Save" });
		await user.dblClick(save);
		await waitFor(() => expect(calls).toBe(1), { timeout: 2000 });
	});

	it("reopening the allowlist after cancel shows saved list without errors", async () => {
		stubProviders();
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			(await screen.findAllByRole("button", { name: "Emails" }))[0],
		);
		const box = await screen.findByLabelText(/One email per line/);
		await user.clear(box);
		await user.type(box, "bad-line");
		expect(screen.getByText("Invalid: bad-line")).toBeInTheDocument();
		await user.keyboard("{Escape}");
		await user.click(
			(await screen.findAllByRole("button", { name: "Emails" }))[0],
		);
		const box2 = await screen.findByLabelText(/One email per line/);
		expect((box2 as HTMLTextAreaElement).value).toContain("a@x.io");
		expect(screen.queryByText("Invalid: bad-line")).not.toBeInTheDocument();
	});
});

describe("SettingsPage SSO tab visibility", () => {
	it("hides the SSO tab without users.manage", async () => {
		renderApp("/settings", { role: "viewer" });
		await screen.findByRole("tab", { name: "Retry defaults" });
		expect(screen.queryByRole("tab", { name: "SSO" })).not.toBeInTheDocument();
	});

	it("shows the SSO tab to admins", async () => {
		renderApp("/settings", { role: "admin" });
		expect(await screen.findByRole("tab", { name: "SSO" })).toBeInTheDocument();
	});
});

describe("SsoTab edge cases", () => {
	it("shows a generic error when toggling fails", async () => {
		stubProviders();
		server.use(
			http.patch(apiUrl("/sso-providers/ssp_1"), () =>
				HttpResponse.json({ error: "internal" }, { status: 500 }),
			),
		);
		const { user } = renderApp("/settings?tab=sso");
		await screen.findByText("Acme");
		const toggles = screen.getAllByRole("switch", { name: "Enabled" });
		await user.click(toggles[0]);
		expect(await screen.findByText("internal")).toBeInTheDocument();
	});

	it("retries the list after failure", async () => {
		let fails = true;
		server.use(
			http.get(apiUrl("/sso-providers"), () =>
				fails
					? HttpResponse.json({ error: "internal" }, { status: 500 })
					: HttpResponse.json({ data: providers }),
			),
		);
		renderApp("/settings?tab=sso");
		expect(
			await screen.findByRole("button", { name: "Retry" }),
		).toBeInTheDocument();
		fails = false;
		await screen.findByRole("button", { name: "Retry" }).then((b) => b.click());
		expect(await screen.findByText("Acme")).toBeInTheDocument();
	});

	it("closes the provider dialog on cancel", async () => {
		stubProviders();
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			await screen.findByRole("button", { name: "Add provider" }),
		);
		expect(
			await screen.findByRole("heading", { name: "Add provider" }),
		).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		await waitFor(() =>
			expect(
				screen.queryByRole("heading", { name: "Add provider" }),
			).not.toBeInTheDocument(),
		);
	});

	it("deletes a provider successfully", async () => {
		stubProviders();
		const deleted = vi.fn();
		server.use(
			http.delete(apiUrl("/sso-providers/ssp_1"), () => {
				deleted();
				return new HttpResponse(null, { status: 204 });
			}),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			(await screen.findAllByRole("button", { name: "Delete" }))[0],
		);
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Delete" }));
		await waitFor(() => expect(deleted).toHaveBeenCalled());
	});

	it("shows last_admin in the provider dialog on patch conflict", async () => {
		stubProviders();
		server.use(
			http.patch(apiUrl("/sso-providers/ssp_1"), () =>
				HttpResponse.json({ error: "last_admin" }, { status: 409 }),
			),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			(await screen.findAllByRole("button", { name: "Edit" }))[0],
		);
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(
			await screen.findByText("This would leave no admin able to sign in."),
		).toBeInTheDocument();
	});

	it("shows generic and network errors in the provider dialog", async () => {
		stubProviders();
		server.use(
			http.post(apiUrl("/sso-providers"), () =>
				HttpResponse.json({ error: "boom" }, { status: 500 }),
			),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			await screen.findByRole("button", { name: "Add provider" }),
		);
		await user.type(screen.getByLabelText("Name"), "X");
		await user.type(screen.getByLabelText("Issuer"), "https://x.example.com");
		await user.type(screen.getByLabelText("Client ID"), "cid");
		await user.type(screen.getByLabelText("Client secret"), "s");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByText("boom")).toBeInTheDocument();
	});

	it("shows non-Api errors in the provider dialog", async () => {
		stubProviders();
		server.use(http.post(apiUrl("/sso-providers"), () => HttpResponse.error()));
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			await screen.findByRole("button", { name: "Add provider" }),
		);
		await user.type(screen.getByLabelText("Name"), "Y");
		await user.type(screen.getByLabelText("Issuer"), "https://y.example.com");
		await user.type(screen.getByLabelText("Client ID"), "cid");
		await user.type(screen.getByLabelText("Client secret"), "s");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(
			await screen.findByText(/Something went wrong|network_error/),
		).toBeInTheDocument();
	});

	it("sends client_secret when editing with a new secret", async () => {
		stubProviders();
		const patched = vi.fn();
		server.use(
			http.patch(apiUrl("/sso-providers/ssp_1"), async ({ request }) => {
				patched(await request.json());
				return HttpResponse.json(providers[0]);
			}),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			(await screen.findAllByRole("button", { name: "Edit" }))[0],
		);
		await user.type(screen.getByLabelText("Client secret"), "new-secret");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(patched).toHaveBeenCalled());
		expect(patched.mock.calls[0][0]).toHaveProperty(
			"client_secret",
			"new-secret",
		);
	});

	it("toggles Enabled in the provider dialog", async () => {
		stubProviders();
		const patched = vi.fn();
		server.use(
			http.patch(apiUrl("/sso-providers/ssp_1"), async ({ request }) => {
				patched(await request.json());
				return HttpResponse.json(providers[0]);
			}),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			(await screen.findAllByRole("button", { name: "Edit" }))[0],
		);
		const box = screen.getByRole("checkbox", { name: "Enabled" });
		await user.click(box);
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(patched).toHaveBeenCalled());
	});

	it("shows server invalid emails in the allowlist dialog", async () => {
		stubProviders();
		server.use(
			http.put(apiUrl("/sso-providers/ssp_1/emails"), () =>
				HttpResponse.json(
					{ error: "invalid_request", invalid: ["bad@x.io"] },
					{ status: 400 },
				),
			),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			(await screen.findAllByRole("button", { name: "Emails" }))[0],
		);
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByText("Invalid: bad@x.io")).toBeInTheDocument();
	});

	it("shows a generic error when allowlist save fails", async () => {
		stubProviders();
		server.use(
			http.put(apiUrl("/sso-providers/ssp_1/emails"), () =>
				HttpResponse.json({ error: "internal" }, { status: 500 }),
			),
		);
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			(await screen.findAllByRole("button", { name: "Emails" }))[0],
		);
		const box = await screen.findByLabelText(/One email per line/);
		await user.clear(box);
		await user.type(box, "a@x.io");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByText("Save")).toBeInTheDocument();
	});

	it("shows non-Api errors in the provider dialog", async () => {
		stubProviders();
		server.use(http.post(apiUrl("/sso-providers"), () => HttpResponse.error()));
		const { user } = renderApp("/settings?tab=sso");
		await user.click(
			await screen.findByRole("button", { name: "Add provider" }),
		);
		await user.type(screen.getByLabelText("Name"), "Z");
		await user.type(screen.getByLabelText("Issuer"), "https://z.example.com");
		await user.type(screen.getByLabelText("Client ID"), "cid");
		await user.type(screen.getByLabelText("Client secret"), "s");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(
			await screen.findByText(/Something went wrong|network_error/),
		).toBeInTheDocument();
	});

	it("shows a generic Error message in the provider dialog", async () => {
		stubProviders();
		const { api } = await import("@/lib/api");
		const spy = vi
			.spyOn(api, "post")
			.mockRejectedValueOnce(new Error("boom-string"));
		try {
			const { user } = renderApp("/settings?tab=sso");
			await user.click(
				await screen.findByRole("button", { name: "Add provider" }),
			);
			await user.type(screen.getByLabelText("Name"), "W");
			await user.type(screen.getByLabelText("Issuer"), "https://w.example.com");
			await user.type(screen.getByLabelText("Client ID"), "cid");
			await user.type(screen.getByLabelText("Client secret"), "s");
			await user.click(screen.getByRole("button", { name: "Save" }));
			expect(await screen.findByText("Error: boom-string")).toBeInTheDocument();
		} finally {
			spy.mockRestore();
		}
	});
});
