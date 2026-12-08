import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SsoButton } from "@/components/SsoButton";

describe("SsoButton", () => {
	it("links to the provider start route with a safe next", () => {
		render(
			<SsoButton providerId="ssp_123" name="Fake IdP" next="/events?x=1" />,
		);
		const link = screen.getByRole("link", { name: "Sign in with Fake IdP" });
		expect(link).toHaveAttribute(
			"href",
			"/api/admin/v1/auth/sso/ssp_123/start?next=%2Fevents%3Fx%3D1",
		);
	});

	it("falls back to / for an unsafe next", () => {
		render(
			<SsoButton
				providerId="ssp_123"
				name="Fake IdP"
				next="https://evil.example"
			/>,
		);
		const link = screen.getByRole("link", { name: "Sign in with Fake IdP" });
		expect(link).toHaveAttribute(
			"href",
			"/api/admin/v1/auth/sso/ssp_123/start?next=%2F",
		);
	});
});
