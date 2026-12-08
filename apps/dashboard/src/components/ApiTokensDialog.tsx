import type { ApiToken, CreatedApiToken } from "@hookflare/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { FormField } from "@/components/FormField";
import { SecretRevealDialog } from "@/components/SecretRevealDialog";
import { TimeText } from "@/components/TimeText";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/forms";

const path = (username: string) => `/users/${encodeURIComponent(username)}`;

const CANNOT_SIGN_IN =
	"This user cannot sign in, so they cannot get an API token. With Require SSO sign-in on, they must sign in with SSO first.";

function createErrorText(err: unknown): string {
	return err instanceof ApiError && err.code === "user_has_no_password"
		? CANNOT_SIGN_IN
		: errorText(err);
}

export function ApiTokensDialog({
	username,
	open,
	onOpenChange,
}: {
	username: string;
	open: boolean;
	onOpenChange: (o: boolean) => void;
}) {
	const qc = useQueryClient();
	const key = ["users", username, "tokens"] as const;
	const tokens = useQuery({
		queryKey: key,
		queryFn: () => api.get<{ data: ApiToken[] }>(`${path(username)}/tokens`),
		enabled: open,
	});
	const [name, setName] = useState("");
	const [createError, setCreateError] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const [secret, setSecret] = useState<string | null>(null);
	const [revoking, setRevoking] = useState<ApiToken | null>(null);

	const refresh = () =>
		qc.invalidateQueries({ queryKey: key, refetchType: "all" });

	const create = async () => {
		setCreating(true);
		setCreateError(null);
		try {
			const created = await api.post<CreatedApiToken>(
				`${path(username)}/tokens`,
				{ name: name.trim() },
			);
			setName("");
			setSecret(created.token);
			await refresh();
		} catch (err) {
			setCreateError(createErrorText(err));
		} finally {
			setCreating(false);
		}
	};

	return (
		<>
			<Dialog
				open={open}
				onOpenChange={(o) => {
					/* istanbul ignore else -- @preserve */
					if (!o) {
						setSecret(null);
						setCreateError(null);
					}
					onOpenChange(o);
				}}
			>
				<DialogContent className="max-w-lg">
					<DialogHeader>
						<DialogTitle>API tokens for {username}</DialogTitle>
						<DialogDescription>
							Machine access without Turnstile. A token acts as this user until
							it expires or is revoked.
						</DialogDescription>
					</DialogHeader>
					{tokens.data ? (
						tokens.data.data.length === 0 ? (
							<p className="text-sm text-muted-foreground">
								No API tokens yet.
							</p>
						) : (
							<ul className="space-y-2">
								{tokens.data.data.map((t) => (
									<li
										key={t.id}
										className="flex items-center gap-3 rounded border px-3 py-2 text-sm"
									>
										<div className="min-w-0 flex-1">
											<div className="font-medium">{t.name}</div>
											<div className="text-xs text-muted-foreground">
												Created <TimeText ms={t.created_at} />
												{t.expires_at !== null && (
													<>
														{" · "}expires <TimeText ms={t.expires_at} />
													</>
												)}
												{t.revoked_at !== null && " · revoked"}
											</div>
										</div>
										{t.revoked_at === null && (
											<Button
												variant="outline"
												size="sm"
												aria-label={`Revoke token ${t.name}`}
												onClick={() => setRevoking(t)}
											>
												Revoke
											</Button>
										)}
									</li>
								))}
							</ul>
						)
					) : tokens.error ? (
						<p className="text-sm text-failure">{errorText(tokens.error)}</p>
					) : (
						<p className="text-sm text-muted-foreground">Loading…</p>
					)}
					<div className="flex items-end gap-2">
						<FormField
							className="flex-1"
							htmlFor="token-name"
							label="Token name"
						>
							<Input
								id="token-name"
								value={name}
								onChange={(e) => setName(e.target.value)}
							/>
						</FormField>
						<Button
							disabled={creating || !name.trim()}
							onClick={() => void create()}
						>
							Create token
						</Button>
						<Button
							variant="outline"
							onClick={() => void tokens.refetch()}
							disabled={tokens.isFetching}
						>
							Refresh
						</Button>
					</div>
					{createError && <p className="text-sm text-failure">{createError}</p>}
				</DialogContent>
			</Dialog>
			<SecretRevealDialog
				secret={secret}
				label="API token"
				onClose={() => setSecret(null)}
			/>
			<ConfirmDialog
				open={revoking !== null}
				onOpenChange={(o) => {
					/* istanbul ignore else -- @preserve */
					if (!o) setRevoking(null);
				}}
				title={revoking ? `Revoke token ${revoking.name}?` : ""}
				description="Automation using this token stops working immediately."
				confirmLabel="Revoke"
				destructive
				showReason={false}
				onConfirm={async () => {
					/* istanbul ignore if -- @preserve */
					if (!revoking) return;
					await api.postVoid(`${path(username)}/tokens/${revoking.id}/revoke`);
					await refresh();
				}}
			/>
		</>
	);
}
