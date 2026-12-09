import { useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { FormSection } from "@/components/FormSection";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ApiError } from "@/lib/api";
import { usePutSsoPolicy, useSsoPolicy } from "@/lib/queries/sso-providers";
import { ssoErrorText } from "./ssoErrorText";

const FALLBACK = "Could not update the sign-in policy. Try again.";
const CONFLICT = "The sign-in policy changed in the meantime. Try again.";
const LOAD_ERROR = "Could not load the sign-in policy.";
const SWITCH_ID = "sso-only-switch";
const HINT_ID = "sso-only-hint";

function policyErrorText(err: unknown): string {
	if (err instanceof ApiError && err.code === "conflict") return CONFLICT;
	return ssoErrorText(err, FALLBACK);
}

function lossText(passwordOnlyUsers: number): string {
	return passwordOnlyUsers === 0
		? "No users will lose access."
		: `${passwordOnlyUsers} users without SSO will be signed out and their API tokens revoked.`;
}

function hintText(ssoOnly: boolean): string {
	return ssoOnly
		? "Everyone signs in with SSO. Password sign-in and Change password are off."
		: "Users can sign in with a password or SSO. Turn on to allow SSO sign-in only.";
}

export function SsoPolicySwitch() {
	return (
		<FormSection
			title="Sign-in policy"
			description="Choose how people sign in to the dashboard."
		>
			<SsoPolicyBody />
		</FormSection>
	);
}

function SsoPolicyBody() {
	const policy = useSsoPolicy();
	const put = usePutSsoPolicy();
	const [confirming, setConfirming] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const data = policy.data;
	if (!data) {
		return policy.isError ? (
			<p className="text-sm text-failure">{LOAD_ERROR}</p>
		) : (
			<p className="text-sm text-muted-foreground">Loading…</p>
		);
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
		<>
			<div className="flex items-start justify-between gap-4 rounded-md border border-border p-4">
				<div className="space-y-1">
					<div className="flex items-center gap-2">
						<Label htmlFor={SWITCH_ID}>SSO only</Label>
						<Badge variant={ssoOnly ? "success" : "secondary"}>
							{ssoOnly ? "On" : "Off"}
						</Badge>
					</div>
					<p id={HINT_ID} className="text-sm text-muted-foreground">
						{hintText(ssoOnly)}
					</p>
				</div>
				<Switch
					id={SWITCH_ID}
					aria-describedby={HINT_ID}
					checked={ssoOnly}
					disabled={blocked || put.isPending}
					onCheckedChange={() =>
						ssoOnly ? enableAgain() : setConfirming(true)
					}
				/>
			</div>
			{blocked ? (
				<Alert variant="warning">
					<AlertDescription>
						At least one admin must sign in with SSO first.
					</AlertDescription>
				</Alert>
			) : null}
			{error ? <p className="text-sm text-failure">{error}</p> : null}
			{confirming ? (
				<ConfirmDialog
					open
					title="Turn on SSO only?"
					description={`${lossText(data.password_only_users)}${signOutNote}`}
					confirmLabel="Turn on SSO only"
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
		</>
	);
}
