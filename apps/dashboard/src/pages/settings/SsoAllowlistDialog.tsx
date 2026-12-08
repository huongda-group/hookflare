import { normalizeAllowlist } from "@hookflare/shared";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import {
	usePutSsoAllowlist,
	useSsoAllowlist,
} from "@/lib/queries/sso-providers";
import { ssoErrorText } from "./ssoErrorText";

export function SsoAllowlistDialog({
	providerId,
	providerName,
	onOpenChange,
	onSaved,
}: {
	providerId: string;
	providerName: string;
	onOpenChange: (o: boolean) => void;
	onSaved: () => void;
}) {
	const allowlist = useSsoAllowlist(providerId);
	const put = usePutSsoAllowlist(providerId);
	const saved = (allowlist.data?.emails ?? []).join("\n");
	const [text, setText] = useState<string | null>(null);
	const [serverInvalid, setServerInvalid] = useState<string[]>([]);
	const [backendError, setBackendError] = useState<string | null>(null);
	const value = text ?? saved;
	const lines = value.split("\n");
	const { emails, invalid } = normalizeAllowlist(lines);
	const allInvalid = [
		...invalid,
		...serverInvalid.filter((e) => !invalid.includes(e)),
	];
	const saveDisabled =
		put.isPending || invalid.length > 0 || allowlist.isPending;

	async function save() {
		setServerInvalid([]);
		setBackendError(null);
		try {
			await put.mutateAsync({ emails });
			onSaved();
		} catch (err) {
			const body = (err as { body?: { invalid?: string[] } }).body;
			if (Array.isArray(body?.invalid)) {
				setServerInvalid(body.invalid as string[]);
			} else {
				setBackendError(
					ssoErrorText(err, "Could not save the allowlist. Try again."),
				);
			}
		}
	}

	return (
		<Dialog open onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Allowed emails for {providerName}</DialogTitle>
				</DialogHeader>
				<div className="space-y-3">
					<label htmlFor="sso-emails" className="text-sm font-medium">
						One email per line ({emails.length} valid)
					</label>
					<textarea
						id="sso-emails"
						className="block min-h-32 w-full rounded border px-2 py-1"
						value={value}
						disabled={allowlist.isPending}
						onChange={(e) => {
							setText(e.target.value);
							setServerInvalid([]);
						}}
					/>
					{allInvalid.length > 0 ? (
						<ul className="text-sm text-failure">
							{allInvalid.map((e) => (
								<li key={e}>Invalid: {e}</li>
							))}
						</ul>
					) : null}
					{backendError ? (
						<p className="text-sm text-failure">{backendError}</p>
					) : null}
				</div>
				<DialogFooter>
					<Button disabled={saveDisabled} onClick={save}>
						Save
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
