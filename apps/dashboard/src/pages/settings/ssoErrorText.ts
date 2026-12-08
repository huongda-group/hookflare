import { ApiError } from "@/lib/api";

const LAST_ADMIN_MESSAGE = "This would leave no admin able to sign in.";

const SSO_ERROR_COPY: Record<string, string> = {
	sso_provider_exists: "A provider with this name or issuer already exists.",
	last_admin: LAST_ADMIN_MESSAGE,
	conflict: "The list changed in the meantime. Reload and try again.",
};

export function ssoErrorText(err: unknown, fallback: string): string {
	if (err instanceof ApiError && Object.hasOwn(SSO_ERROR_COPY, err.code)) {
		return SSO_ERROR_COPY[err.code];
	}
	return fallback;
}
