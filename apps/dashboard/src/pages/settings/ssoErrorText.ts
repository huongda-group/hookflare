import { ApiError } from "@/lib/api";

const LAST_ADMIN_MESSAGE = "This would leave no admin able to sign in.";

const SSO_ERROR_COPY: Record<string, string> = {
	sso_provider_exists: "A provider with this name or issuer already exists.",
	last_admin: LAST_ADMIN_MESSAGE,
	conflict: "The list changed in the meantime. Reload and try again.",
	secrets_key_unavailable:
		"The server cannot encrypt the client secret because SECRETS_KEY is missing or invalid. Set SECRETS_KEY (openssl rand -base64 32) and restart the server.",
};

const SSO_FIELD_COPY: Record<string, string> = {
	name: "Name is required and must be at most 64 characters.",
	issuer:
		"Issuer must be an https:// URL, for example https://accounts.google.com (http:// is allowed only for localhost).",
	client_id: "Client ID is required and must be at most 255 characters.",
	client_secret:
		"Client secret is required and must be at most 1024 characters.",
};

function fieldIssueText(err: ApiError): string | undefined {
	const issue = err.issues?.find((i) => Object.hasOwn(SSO_FIELD_COPY, i.path));
	return issue ? SSO_FIELD_COPY[issue.path] : undefined;
}

export function ssoErrorText(err: unknown, fallback: string): string {
	if (!(err instanceof ApiError)) return fallback;
	if (Object.hasOwn(SSO_ERROR_COPY, err.code)) return SSO_ERROR_COPY[err.code];
	return fieldIssueText(err) ?? fallback;
}
