import {
	type Page,
	ROLES,
	type Role,
	ssoEmail,
	type User,
} from "@hookflare/shared";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiTokensDialog } from "@/components/ApiTokensDialog";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { CursorTable } from "@/components/CursorTable";
import { DirtyFormGuard } from "@/components/DirtyFormGuard";
import { FormField } from "@/components/FormField";
import { StatusBadge } from "@/components/StatusBadge";
import { TimeText } from "@/components/TimeText";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/forms";
import { useMe } from "@/lib/permissions";
import { qk } from "@/lib/queries/keys";

type Pending = {
	username: string;
	body: { role?: Role; disabled?: boolean };
	title: string;
	label: string;
};

function ssoErrorText(err: unknown): string {
	if (err instanceof ApiError && err.code === "sso_email_taken") {
		return "Another user already uses this SSO email.";
	}
	if (err instanceof ApiError && err.code === "network_error") {
		return "Something went wrong.";
	}
	return errorText(err);
}

export function UsersTab() {
	const qc = useQueryClient();
	const me = useMe();
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	const [ssoEmail, setSsoEmail] = useState("");
	const [role, setRole] = useState<Role>("viewer");
	const [addError, setAddError] = useState<string | null>(null);
	const [adding, setAdding] = useState(false);
	const [pending, setPending] = useState<Pending | null>(null);
	const [resetUser, setResetUser] = useState<string | null>(null);
	const [ssoUser, setSsoUser] = useState<User | null>(null);
	const [tokensUser, setTokensUser] = useState<string | null>(null);
	const tokensButton = (name: string) => (
		<Button
			variant="outline"
			size="sm"
			aria-label={`API tokens for ${name}`}
			onClick={() => setTokensUser(name)}
		>
			API tokens
		</Button>
	);
	const query = useInfiniteQuery({
		queryKey: qk.users.all,
		queryFn: ({ pageParam }) =>
			api.get<Page<User>>("/users", { limit: 50, cursor: pageParam }),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (last) => last.next_cursor ?? undefined,
	});
	const refresh = () => qc.invalidateQueries({ queryKey: qk.users.all });
	const add = async () => {
		setAdding(true);
		setAddError(null);
		try {
			await api.post("/users", {
				username: username.trim().toLowerCase(),
				role,
				...(password ? { password } : {}),
				...(ssoEmail.trim()
					? { sso_email: ssoEmail.trim().toLowerCase() }
					: {}),
			});
			setUsername("");
			setPassword("");
			setSsoEmail("");
			await refresh();
		} catch (err) {
			setAddError(ssoErrorText(err));
		} finally {
			setAdding(false);
		}
	};
	const addReady =
		!adding &&
		username.trim() !== "" &&
		(password !== "" || ssoEmail.trim() !== "");
	return (
		<div className="space-y-4">
			<DirtyFormGuard
				dirty={username !== "" || password !== "" || ssoEmail !== ""}
			>
				{() => (
					<div className="flex flex-wrap items-end gap-3">
						<FormField
							className="w-56 max-w-full"
							htmlFor="u-username"
							label="Username"
						>
							<Input
								id="u-username"
								autoComplete="off"
								value={username}
								onChange={(e) => setUsername(e.target.value)}
							/>
						</FormField>
						<FormField
							className="w-56 max-w-full"
							htmlFor="u-password"
							label="Password"
						>
							<Input
								id="u-password"
								type="password"
								autoComplete="new-password"
								value={password}
								onChange={(e) => setPassword(e.target.value)}
							/>
						</FormField>
						<FormField
							className="w-56 max-w-full"
							htmlFor="u-sso-email"
							label="SSO email"
						>
							<Input
								id="u-sso-email"
								autoComplete="off"
								value={ssoEmail}
								onChange={(e) => setSsoEmail(e.target.value)}
							/>
						</FormField>
						<Select value={role} onValueChange={(v) => setRole(v as Role)}>
							<SelectTrigger className="w-36" aria-label="Role">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{ROLES.map((r) => (
									<SelectItem key={r} value={r}>
										{r}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Button onClick={() => void add()} disabled={!addReady}>
							Add user
						</Button>
					</div>
				)}
			</DirtyFormGuard>
			{addError && <p className="text-sm text-failure">{addError}</p>}
			<CursorTable<User>
				query={query}
				rowKey={(u) => u.username}
				empty="No users."
				columns={[
					{
						header: "Username",
						cell: (u) => u.username,
					},
					{
						header: "Role",
						cell: (u) => (
							<Select
								value={u.role}
								disabled={u.username === me?.username}
								onValueChange={(v) =>
									setPending({
										username: u.username,
										body: { role: v as Role },
										title: `Change ${u.username} to ${v}?`,
										label: "Change role",
									})
								}
							>
								<SelectTrigger
									className="w-32"
									aria-label={`Role of ${u.username}`}
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{ROLES.map((r) => (
										<SelectItem key={r} value={r}>
											{r}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						),
					},
					{
						header: "Status",
						cell: (u) => (
							<span className="inline-flex flex-wrap items-center gap-2">
								<StatusBadge status={u.disabled_at ? "disabled" : "active"} />
								{u.disabled_at !== null && <TimeText ms={u.disabled_at} />}
								{u.sso_email ? (
									<span className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-secondary px-2 py-1 text-[11px] font-medium whitespace-nowrap text-foreground">
										SSO · {u.sso_email} ·{" "}
										{u.sso_linked ? "linked" : "pending first sign-in"}
									</span>
								) : null}
							</span>
						),
					},
					{
						header: "",
						cell: (u) =>
							u.username === me?.username ? (
								<div className="flex gap-2">{tokensButton(u.username)}</div>
							) : (
								<div className="flex gap-2">
									<Button
										variant="outline"
										size="sm"
										aria-label={`Reset password for ${u.username}`}
										onClick={() => setResetUser(u.username)}
									>
										Reset password
									</Button>
									<Button
										variant="outline"
										size="sm"
										aria-label={`Edit SSO access for ${u.username}`}
										onClick={() => setSsoUser(u)}
									>
										Edit SSO access
									</Button>
									{tokensButton(u.username)}
									{u.disabled_at ? (
										<Button
											variant="outline"
											size="sm"
											aria-label={`Enable ${u.username}`}
											onClick={() =>
												setPending({
													username: u.username,
													body: { disabled: false },
													title: `Enable ${u.username}?`,
													label: "Enable",
												})
											}
										>
											Enable
										</Button>
									) : (
										<Button
											variant="outline"
											size="sm"
											aria-label={`Disable ${u.username}`}
											onClick={() =>
												setPending({
													username: u.username,
													body: { disabled: true },
													title: `Disable ${u.username}?`,
													label: "Disable",
												})
											}
										>
											Disable
										</Button>
									)}
								</div>
							),
					},
				]}
			/>
			<ConfirmDialog
				open={pending !== null}
				onOpenChange={(o) => {
					/* istanbul ignore else -- @preserve */
					if (!o) setPending(null);
				}}
				title={pending?.title ?? ""}
				description="The change applies on the user's next request."
				confirmLabel={pending?.label ?? "Confirm"}
				destructive={pending?.body.disabled === true}
				onConfirm={async (reason) => {
					/* istanbul ignore if -- @preserve */
					if (!pending) return;
					await api.patch(`/users/${encodeURIComponent(pending.username)}`, {
						...pending.body,
						...(reason ? { reason } : {}),
					});
					await refresh();
				}}
			/>
			<ResetPasswordDialog
				username={resetUser}
				onOpenChange={(o) => {
					/* istanbul ignore else -- @preserve */
					if (!o) setResetUser(null);
				}}
			/>
			{ssoUser !== null && (
				<SsoAccessDialog
					key={ssoUser.username}
					user={ssoUser}
					onClose={() => setSsoUser(null)}
					onSaved={refresh}
				/>
			)}
			{tokensUser !== null && (
				<ApiTokensDialog
					username={tokensUser}
					open
					onOpenChange={(o) => {
						/* istanbul ignore else -- @preserve */
						if (!o) setTokensUser(null);
					}}
				/>
			)}
		</div>
	);
}

function ResetPasswordDialog({
	username,
	onOpenChange,
}: {
	username: string | null;
	onOpenChange: (o: boolean) => void;
}) {
	const [password, setPassword] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [saved, setSaved] = useState(false);
	const dirty = password.length > 0 && !saved;
	const close = () => {
		setPassword("");
		setError(null);
		setSaved(false);
		onOpenChange(false);
	};
	const reset = async () => {
		/* istanbul ignore if -- @preserve */
		if (!username) return;
		setBusy(true);
		setError(null);
		try {
			await api.postVoid(`/users/${encodeURIComponent(username)}/password`, {
				password,
			});
			setSaved(true);
		} catch (err) {
			setError(errorText(err));
		} finally {
			setBusy(false);
		}
	};
	return (
		<DirtyFormGuard dirty={dirty}>
			{(requestClose) => (
				<Dialog
					open={username !== null}
					onOpenChange={(o) => {
						/* istanbul ignore else -- @preserve */
						if (!o) requestClose(close);
					}}
				>
					<DialogContent>
						<DialogHeader>
							<DialogTitle>Reset password for {username}</DialogTitle>
						</DialogHeader>
						{saved ? (
							<>
								<p className="text-sm">
									The password was reset. {username} was signed out everywhere;
									hand over the new password out of band.
								</p>
								<DialogFooter>
									<Button onClick={close}>Close</Button>
								</DialogFooter>
							</>
						) : (
							<>
								<FormField htmlFor="reset-password" label="New password">
									<Input
										id="reset-password"
										type="password"
										autoComplete="new-password"
										value={password}
										onChange={(e) => setPassword(e.target.value)}
									/>
								</FormField>
								{error && <p className="text-sm text-failure">{error}</p>}
								<DialogFooter>
									<Button variant="outline" onClick={() => requestClose(close)}>
										Cancel
									</Button>
									<Button
										disabled={busy || !password}
										onClick={() => void reset()}
									>
										Reset password
									</Button>
								</DialogFooter>
							</>
						)}
					</DialogContent>
				</Dialog>
			)}
		</DirtyFormGuard>
	);
}

function SsoAccessDialog({
	user,
	onClose,
	onSaved,
}: {
	user: User;
	onClose: () => void;
	onSaved: () => void;
}) {
	const username = user.username;
	const current = user.sso_email ?? null;
	const [email, setEmail] = useState(current ?? "");
	const [clientError, setClientError] = useState<string | null>(null);
	const [serverError, setServerError] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);
	const [busy, setBusy] = useState(false);
	const send = async (value: string | null) => {
		setBusy(true);
		setClientError(null);
		setServerError(null);
		try {
			await api.patch(`/users/${encodeURIComponent(username)}`, {
				sso_email: value,
			});
			onSaved();
			onClose();
		} catch (err) {
			if (err instanceof ApiError && err.code === "network_error") {
				setFailed(true);
			}
			setServerError(ssoErrorText(err));
		} finally {
			setBusy(false);
		}
	};
	const save = () => {
		const trimmed = email.trim();
		if (!ssoEmail.safeParse(trimmed).success) {
			setClientError("Enter a valid email address.");
			return;
		}
		void send(trimmed.toLowerCase());
	};
	return (
		<Dialog
			open
			onOpenChange={(o) => {
				/* istanbul ignore else -- @preserve */
				if (!o) onClose();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Edit SSO access for {username}</DialogTitle>
				</DialogHeader>
				<p className="text-sm text-muted-foreground">
					Saving or removing signs the user out everywhere and revokes their API
					tokens.
				</p>
				<FormField htmlFor="sso-email" label="SSO email">
					<Input
						id="sso-email"
						autoComplete="off"
						value={email}
						onChange={(e) => setEmail(e.target.value)}
					/>
				</FormField>
				{(clientError ?? serverError) && (
					<p className="text-sm text-failure">{clientError ?? serverError}</p>
				)}
				<DialogFooter>
					<Button variant="outline" onClick={onClose}>
						Cancel
					</Button>
					{failed ? (
						<Button
							onClick={() => {
								onSaved();
								onClose();
							}}
						>
							Reload list
						</Button>
					) : (
						<>
							{current !== null && (
								<Button
									variant="destructive"
									disabled={busy}
									onClick={() => void send(null)}
								>
									Remove SSO access
								</Button>
							)}
							<Button disabled={busy} onClick={save}>
								Save SSO access
							</Button>
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
