import { expect, test } from "@playwright/test";

test.use({ baseURL: "http://127.0.0.1:8789" });

const FAKE_OIDC_PORT = process.env.FAKE_OIDC_PORT ?? "9400";
const ISSUER = `http://127.0.0.1:${FAKE_OIDC_PORT}`;

async function setupPasswordAdmin(page: import("@playwright/test").Page) {
	await page.goto("/setup");
	await page.getByLabel("Username").fill("admin");
	await page.getByLabel("Password", { exact: true }).fill("correct-horse-battery");
	await page.getByLabel("Confirm password", { exact: true }).fill("correct-horse-battery");
	await page.getByRole("button", { name: "Create admin account" }).click();
	await expect(
		page.getByRole("button", { name: /Account: admin/ }),
	).toBeVisible();
	await page.goto("/projects");
	await page.getByRole("button", { name: "New project" }).first().click();
	await page.getByLabel("Name").fill("E2E");
	await page.getByRole("button", { name: "Create" }).click();
	await expect(page.getByRole("combobox", { name: "Active project" })).toContainText("E2E");
}

async function addProvider(page: import("@playwright/test").Page) {
	await page.goto("/settings?tab=sso");
	await page.getByRole("button", { name: "Add provider" }).click();
	await page.getByLabel("Name").fill("Fake IdP");
	await page.getByLabel("Issuer").fill(ISSUER);
	await page.getByLabel("Client ID").fill("hookflare-e2e");
	await page.getByLabel("Client secret").fill("e2e-secret");
	await page.getByRole("button", { name: "Save" }).click();
	await expect(page.getByText("Fake IdP")).toBeVisible();
}

async function setAllowlist(page: import("@playwright/test").Page, emails: string[]) {
	await page.goto("/settings?tab=sso");
	await page.getByRole("button", { name: "Emails" }).first().click();
	const box = page.getByLabel(/One email per line/);
	await box.clear();
	if (emails.length > 0) {
		await box.fill(emails.join("\n"));
	}
	await page.getByRole("button", { name: "Save" }).click();
	await expect(page.getByRole("dialog")).toBeHidden({ timeout: 10000 });
}

async function ssoLogin(page: import("@playwright/test").Page, email: string) {
	await page.goto("/login");
	await page.getByRole("link", { name: "Sign in with Fake IdP" }).click();
	await page.getByLabel("Email").fill(email);
	await page.getByRole("button", { name: "Continue" }).click();
}

async function signOut(page: import("@playwright/test").Page) {
	await page.getByRole("button", { name: /^Account:/ }).click();
	await page.getByRole("menuitem", { name: "Log out" }).click();
	await page.getByRole("dialog", { name: "Log out?" }).getByRole("button", { name: "Log out" }).click();
	await expect(page).toHaveURL(/\/login/);
}

test.describe.serial("SSO providers managed in Settings", () => {
	test("sets up with a password admin, adds a provider, and allowlists a viewer", async ({ page }) => {
		await setupPasswordAdmin(page);
		await addProvider(page);
		await setAllowlist(page, ["viewer@example.com"]);
		await expect(page.getByText("Fake IdP", { exact: true })).toBeVisible();
	});

	test("signs the allowlisted viewer in with SSO", async ({ browser }) => {
		const viewer = await browser.newContext();
		const page = await viewer.newPage();
		try {
			await ssoLogin(page, "viewer@example.com");
			await expect(
				page.getByRole("button", { name: /Account: viewer@example\.com/ }),
			).toBeVisible();
		} finally {
			await viewer.close();
		}
	});

	test("refuses a non-allowlisted email", async ({ page }) => {
		await ssoLogin(page, "stranger@example.com");
		await expect(page).toHaveURL(/\/login\?sso_error=sso_not_allowed/);
		await expect(
			page.getByText("This email is not allowed to sign in with single sign-on."),
		).toBeVisible();
	});

	test("revokes the viewer as soon as the email is removed", async ({ browser }) => {
		const admin = await browser.newContext({ storageState: undefined });
		const adminPage = await admin.newPage();
		try {
			await adminPage.goto("/login");
			await adminPage.getByLabel("Username").fill("admin");
			await adminPage.getByLabel("Password", { exact: true }).fill("correct-horse-battery");
			await adminPage.getByRole("button", { name: "Sign in", exact: true }).click();
			await expect(
				adminPage.getByRole("button", { name: /Account: admin/ }),
			).toBeVisible();

			const viewer = await browser.newContext();
			const viewerPage = await viewer.newPage();
			try {
				await ssoLogin(viewerPage, "viewer@example.com");
				await expect(
					viewerPage.getByRole("button", { name: /Account: viewer@example\.com/ }),
				).toBeVisible();

				await setAllowlist(adminPage, []);
				await viewerPage.reload();
				await expect(viewerPage).toHaveURL(/\/login/, { timeout: 15000 });
			} finally {
				await viewer.close();
			}
		} finally {
			await admin.close();
		}
	});
});
