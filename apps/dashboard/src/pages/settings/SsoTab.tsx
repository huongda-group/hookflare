import { useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { DataState } from "@/components/DataState";
import { FormSection } from "@/components/FormSection";
import { Button } from "@/components/ui/button";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import {
	useDeleteSsoProvider,
	usePatchSsoProvider,
	useSsoProviders,
} from "@/lib/queries/sso-providers";
import { SsoAllowlistDialog } from "./SsoAllowlistDialog";
import { SsoPolicySwitch } from "./SsoPolicySwitch";
import { SsoProviderDialog } from "./SsoProviderDialog";
import { ssoErrorText } from "./ssoErrorText";

function EnabledToggle({ id, enabled }: { id: string; enabled: boolean }) {
	const patch = usePatchSsoProvider(id);
	const [error, setError] = useState<string | null>(null);
	return (
		<div>
			<input
				type="checkbox"
				role="switch"
				aria-label="Enabled"
				aria-checked={enabled}
				checked={enabled}
				onChange={() => {
					setError(null);
					patch.mutate(
						{ enabled: !enabled },
						{
							onError: (err) => {
								setError(
									ssoErrorText(
										err,
										"Could not update the provider. Try again.",
									),
								);
							},
						},
					);
				}}
			/>
			{error ? <p className="text-sm text-failure">{error}</p> : null}
		</div>
	);
}

export function SsoTab() {
	const list = useSsoProviders();
	const providers = list.data?.data ?? [];
	const [editing, setEditing] = useState<
		(typeof providers)[number] | "new" | null
	>(null);
	const [emailsFor, setEmailsFor] = useState<(typeof providers)[number] | null>(
		null,
	);
	const [deleting, setDeleting] = useState<(typeof providers)[number] | null>(
		null,
	);
	const del = useDeleteSsoProvider(deleting?.id ?? "");
	const callbackUrl = `${window.location.origin}/api/admin/v1/auth/sso/callback`;

	async function copyCallback() {
		await navigator.clipboard.writeText(callbackUrl);
	}

	function invalidate() {
		void list.refetch();
	}

	return (
		<div className="space-y-8">
			<SsoPolicySwitch />
			<FormSection
				title="Single sign-on"
				description="Manage OpenID Connect providers and their email allowlists."
			>
				<div className="flex items-center justify-between gap-3">
					<span className="text-sm text-muted-foreground">{callbackUrl}</span>
					<Button variant="outline" size="sm" onClick={copyCallback}>
						Copy
					</Button>
				</div>
				<div className="flex items-center justify-between">
					<span className="text-sm text-muted-foreground">
						{list.data ? `${providers.length} provider(s)` : null}
					</span>
					<Button onClick={() => setEditing("new")}>Add provider</Button>
				</div>
				<DataState
					pending={list.isPending}
					error={list.error}
					hasData={list.data !== undefined}
					retrying={list.isRefetching}
					onRetry={() => void list.refetch()}
				>
					{providers.length === 0 ? (
						<p>No SSO providers yet.</p>
					) : (
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Name</TableHead>
									<TableHead>Issuer</TableHead>
									<TableHead>Enabled</TableHead>
									<TableHead>Emails</TableHead>
									<TableHead>Users</TableHead>
									<TableHead />
								</TableRow>
							</TableHeader>
							<TableBody>
								{providers.map((p) => (
									<TableRow key={p.id}>
										<TableCell>{p.name}</TableCell>
										<TableCell>{p.issuer}</TableCell>
										<TableCell>
											<EnabledToggle id={p.id} enabled={p.enabled} />
										</TableCell>
										<TableCell>{p.allowed_email_count}</TableCell>
										<TableCell>{p.bound_user_count}</TableCell>
										<TableCell className="space-x-2 text-right">
											<Button
												size="sm"
												variant="outline"
												onClick={() => setEditing(p)}
											>
												Edit
											</Button>
											<Button
												size="sm"
												variant="outline"
												onClick={() => setEmailsFor(p)}
											>
												Emails
											</Button>
											<Button
												size="sm"
												variant="destructive"
												onClick={() => setDeleting(p)}
											>
												Delete
											</Button>
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}
				</DataState>
				{editing ? (
					<SsoProviderDialog
						provider={editing === "new" ? undefined : editing}
						onOpenChange={() => setEditing(null)}
						onSaved={() => {
							setEditing(null);
							invalidate();
						}}
					/>
				) : null}
				{emailsFor ? (
					<SsoAllowlistDialog
						providerId={emailsFor.id}
						providerName={emailsFor.name}
						onOpenChange={() => setEmailsFor(null)}
						onSaved={() => {
							setEmailsFor(null);
							invalidate();
						}}
					/>
				) : null}
				{deleting ? (
					<ConfirmDialog
						open
						title={`Delete ${deleting.name}?`}
						description={`${deleting.bound_user_count} bound users lose SSO access and are signed out.`}
						confirmLabel="Delete"
						errorMessage={(err) =>
							ssoErrorText(err, "Could not delete the provider. Try again.")
						}
						onOpenChange={() => setDeleting(null)}
						onConfirm={async (reason) => {
							await del.mutateAsync(reason ? { reason } : {});
							setDeleting(null);
							invalidate();
						}}
					/>
				) : null}
			</FormSection>
		</div>
	);
}
