import { describe, expect, it } from "vitest";
import { normalizeEmail } from "../../../src/admin/auth/oidc-config";

describe("normalizeEmail", () => {
	it("trims and lowercases", () => {
		expect(normalizeEmail("  Alice@X.IO ")).toBe("alice@x.io");
	});
});
