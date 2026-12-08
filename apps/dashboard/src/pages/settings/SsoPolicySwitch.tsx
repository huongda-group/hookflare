import { useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useMeQuery } from "@/lib/queries/me";
import { usePutSsoPolicy, useSsoPolicy } from "@/lib/queries/sso-providers";
import { ssoErrorText } from "./ssoErrorText";

const FALLBACK = "Could not update the sign-in policy. Try again.";

export function SsoPolicySwitch() {
	const policy = useSsoPolicy();
	const me = useMeQuery();
	const put = usePutSsoPolicy();
	const [confirming, setConfirming] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const data = policy.data;
	if (!data) return null;
	const version = data.updated_at;
	const ssoOnly = !data.password_login;
	const blocked = !data.sso_admin_ready && data.password_login;
	const signedOutToo = me.data?.sso_provider_name === null;
	const signOutNote = signedOutToo ? " You will be signed out too." : "";

	function enableAgain() {
		setError(null);
		put.mutate(
			{ password_login: true, version },
			{ onError: (err) => setError(ssoErrorText(err, FALLBACK)) },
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
					description={`${data.password_only_users} users without SSO will be signed out and their API tokens revoked.${signOutNote}`}
					confirmLabel="Require SSO"
					destructive
					errorMessage={(err) => ssoErrorText(err, FALLBACK)}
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
