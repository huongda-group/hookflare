import type { SsoProvider } from "@hookflare/shared";
import { useRef, useState } from "react";
import { FormField } from "@/components/FormField";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ApiError } from "@/lib/api";
import {
	useCreateSsoProvider,
	usePatchSsoProvider,
} from "@/lib/queries/sso-providers";

function friendlyError(err: unknown): string {
	if (err instanceof ApiError && err.code === "sso_provider_exists") {
		return "A provider with this name or issuer already exists.";
	}
	if (err instanceof ApiError && err.code === "last_admin") {
		return "This would leave no admin able to sign in.";
	}
	if (err instanceof ApiError) {
		return err.message;
	}
	return String(err);
}

export function SsoProviderDialog({
	provider,
	onOpenChange,
	onSaved,
}: {
	provider?: SsoProvider;
	onOpenChange: (o: boolean) => void;
	onSaved: () => void;
}) {
	const editing = Boolean(provider);
	const [name, setName] = useState(provider?.name ?? "");
	const [issuer, setIssuer] = useState(provider?.issuer ?? "");
	const [clientId, setClientId] = useState(provider?.client_id ?? "");
	const [clientSecret, setClientSecret] = useState("");
	const [enabled, setEnabled] = useState(provider?.enabled ?? true);
	const [error, setError] = useState<string | null>(null);
	const inFlight = useRef(false);
	const create = useCreateSsoProvider();
	const patch = usePatchSsoProvider(provider?.id ?? "");
	const pending = create.isPending || patch.isPending;

	async function save() {
		if (inFlight.current) return;
		inFlight.current = true;
		setError(null);
		try {
			if (provider) {
				const body: Record<string, unknown> = {
					name,
					client_id: clientId,
					enabled,
				};
				if (clientSecret !== "") {
					body.client_secret = clientSecret;
				}
				await patch.mutateAsync(body);
			} else {
				await create.mutateAsync({
					name,
					issuer,
					client_id: clientId,
					client_secret: clientSecret,
					enabled,
				});
			}
			onSaved();
		} catch (err) {
			setError(friendlyError(err));
		} finally {
			inFlight.current = false;
		}
	}

	return (
		<Dialog open onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{editing ? "Edit provider" : "Add provider"}
					</DialogTitle>
				</DialogHeader>
				<div className="space-y-3">
					<FormField htmlFor="sso-name" label="Name">
						<Input
							id="sso-name"
							value={name}
							onChange={(e) => setName(e.target.value)}
						/>
					</FormField>
					<FormField htmlFor="sso-issuer" label="Issuer">
						<Input
							id="sso-issuer"
							value={issuer}
							readOnly={editing}
							onChange={(e) => setIssuer(e.target.value)}
						/>
					</FormField>
					<FormField htmlFor="sso-client-id" label="Client ID">
						<Input
							id="sso-client-id"
							value={clientId}
							onChange={(e) => setClientId(e.target.value)}
						/>
					</FormField>
					<FormField htmlFor="sso-client-secret" label="Client secret">
						<Input
							id="sso-client-secret"
							type="password"
							autoComplete="off"
							placeholder={
								editing ? "Leave empty to keep the current secret" : undefined
							}
							value={clientSecret}
							onChange={(e) => setClientSecret(e.target.value)}
						/>
					</FormField>
					<label className="flex items-center gap-2 text-sm">
						<input
							type="checkbox"
							checked={enabled}
							onChange={(e) => setEnabled(e.target.checked)}
						/>
						Enabled
					</label>
					{error ? <p className="text-sm text-failure">{error}</p> : null}
				</div>
				<div className="flex justify-end gap-2 pt-4">
					<Button disabled={pending} onClick={save}>
						Save
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
