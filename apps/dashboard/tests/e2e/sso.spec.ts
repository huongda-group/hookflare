import { expect, test } from "@playwright/test";

test.use({ baseURL: "http://127.0.0.1:8789" });

async function ssoLogin(page: import("@playwright/test").Page, email: string) {
	await page.goto("/login");
	await page.getByRole("link", { name: "Sign in with Fake IdP" }).click();
	await page.getByLabel("Email").fill(email);
	await page.getByRole("button", { name: "Continue" }).click();
}

test.describe
	.serial("SSO login with a fake OIDC provider", () => {
		test("bootstraps the first admin via SSO", async ({ page }) => {
			await page.goto("/setup");
			const link = page.getByRole("link", { name: "Sign in with Fake IdP" });
			await expect(link).toBeVisible();
			await expect(
				page.getByText(
					"Sign in with an admin email listed in OIDC_ADMIN_EMAILS.",
				),
			).toBeVisible();
			await expect(page.getByLabel("Username", { exact: true })).toHaveCount(0);
			await link.click();
			await page.getByLabel("Email").fill("owner@example.com");
			await page.getByRole("button", { name: "Continue" }).click();
			await expect(
				page.getByRole("button", { name: /Account: owner@example\.com/ }),
			).toBeVisible();
		});

		test("grants SSO access to a viewer", async ({ page }) => {
			await ssoLogin(page, "owner@example.com");
			await expect(
				page.getByRole("button", { name: /Account: owner@example\.com/ }),
			).toBeVisible();
			await page
				.locator("header", {
					has: page.getByRole("heading", { name: "Projects" }),
				})
				.getByRole("button", { name: "New project" })
				.click();
			await page.getByLabel("Name").fill("SSO");
			await page.getByRole("button", { name: "Create" }).click();
			await expect(
				page.getByRole("combobox", { name: "Active project" }),
			).toContainText("SSO");
			await page.goto("/settings?tab=users");
			await page.getByLabel("Username").fill("viewer@example.com");
			await page.getByLabel("SSO email").fill("viewer@example.com");
			await page.getByRole("button", { name: "Add user" }).click();
			await expect(page.getByText("viewer@example.com").first()).toBeVisible();
			await page.getByRole("button", { name: /^Account:/ }).click();
			await page.getByRole("menuitem", { name: "Log out" }).click();
			await page
				.getByRole("dialog", { name: "Log out?" })
				.getByRole("button", { name: "Log out" })
				.click();
			await expect(page).toHaveURL(/\/login/);
		});

		test("signs the viewer in without the Users tab", async ({ page }) => {
			await ssoLogin(page, "viewer@example.com");
			await expect(
				page.getByRole("button", { name: /Account: viewer@example\.com/ }),
			).toBeVisible();
			await page.goto("/settings?tab=users");
			await expect(page.getByRole("tab", { name: "Users" })).toHaveCount(0);
		});

		test("refuses an unlisted email with the not-allowed message", async ({
			page,
		}) => {
			await page.goto("/login");
			await page.getByRole("link", { name: "Sign in with Fake IdP" }).click();
			await page.getByLabel("Email").fill("stranger@example.com");
			await page.getByRole("button", { name: "Continue" }).click();
			await expect(page).toHaveURL(/\/login\?sso_error=sso_not_provisioned/);
			await expect(
				page.getByText(
					"This account is not allowed to sign in. Ask an admin for access.",
				),
			).toBeVisible();
		});

		test("still offers password login", async ({ page }) => {
			await page.goto("/login");
			await expect(page.getByLabel("Username", { exact: true })).toBeVisible();
			await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
			await expect(
				page.getByRole("button", { name: "Sign in", exact: true }),
			).toBeVisible();
		});
	});
