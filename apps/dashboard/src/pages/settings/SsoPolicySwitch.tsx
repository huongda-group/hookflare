import { useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { ApiError } from "@/lib/api";
import { usePutSsoPolicy, useSsoPolicy } from "@/lib/queries/sso-providers";
import { ssoErrorText } from "./ssoErrorText";

const FALLBACK = "Could not update the sign-in policy. Try again.";
const CONFLICT = "The sign-in policy changed in the meantime. Try again.";
const LOAD_ERROR = "Could not load the sign-in policy.";

function policyErrorText(err: unknown): string {
	if (err instanceof ApiError && err.code === "conflict") return CONFLICT;
	return ssoErrorText(err, FALLBACK);
}

function lossText(passwordOnlyUsers: number): string {
	return passwordOnlyUsers === 0
		? "No users will lose access."
		: `${passwordOnlyUsers} users without SSO will be signed out and their API tokens revoked.`;
}

export function SsoPolicySwitch() {
	const policy = useSsoPolicy();
	const put = usePutSsoPolicy();
	const [confirming, setConfirming] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const data = policy.data;
	if (!data) {
		return policy.isError ? (
			<p className="text-sm text-failure">{LOAD_ERROR}</p>
		) : null;
	}
	const version = data.updated_at;
	const ssoOnly = !data.password_login;
	const blocked = !data.sso_admin_ready && data.password_login;
	const signOutNote = data.requester_keeps_access
		? ""
		: " You will be signed out too.";

	function enableAgain() {
		setError(null);
		put.mutate(
			{ password_login: true, version },
			{ onError: (err) => setError(policyErrorText(err)) },
		);
	}

	return (
		<div className="space-y-1">
			<label className="flex items-center gap-2 text-sm font-medium">
				<input
					type="checkbox"
					role="switch"
					aria-checked={ssoOnly}
					checked={ssoOnly}
					disabled={blocked || put.isPending}
					onChange={() => (ssoOnly ? enableAgain() : setConfirming(true))}
				/>
				Require SSO sign-in
			</label>
			{blocked ? (
				<p className="text-sm text-muted-foreground">
					At least one admin must sign in with SSO first.
				</p>
			) : null}
			{error ? <p className="text-sm text-failure">{error}</p> : null}
			{confirming ? (
				<ConfirmDialog
					open
					title="Require SSO sign-in?"
					description={`${lossText(data.password_only_users)}${signOutNote}`}
					confirmLabel="Require SSO"
					destructive
					errorMessage={policyErrorText}
					onOpenChange={() => setConfirming(false)}
					onConfirm={(reason) =>
						put.mutateAsync({
							password_login: false,
							version,
							...(reason ? { reason } : {}),
						})
					}
				/>
			) : null}
		</div>
	);
}
