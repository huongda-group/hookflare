import { loginRequest } from "@hookflare/shared";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { AuthLayout, focusFirstInvalidField } from "@/components/AuthLayout";
import { FormField } from "@/components/FormField";
import { PasswordField } from "@/components/PasswordField";
import { FieldError } from "@/components/ProjectFormDialog";
import { SsoButton } from "@/components/SsoButton";
import { TurnstileWidget } from "@/components/TurnstileWidget";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { ApiError } from "@/lib/api";
import { applyServerIssues } from "@/lib/forms";
import { safeNext } from "@/lib/next";
import { authStateQuery, login } from "@/lib/queries/auth";
import { qk } from "@/lib/queries/keys";

export const loginSearch = z.object({
	next: z.string().optional().catch(undefined),
	sso_error: z.string().optional().catch(undefined),
});
export type LoginSearch = z.infer<typeof loginSearch>;

const SSO_ERROR_COPY: Record<string, string> = {
	sso_failed: "Single sign-on failed. Try again.",
	sso_unavailable: "The identity provider is unavailable. Try again later.",
	sso_not_allowed: "This email is not allowed to sign in with single sign-on.",
	sso_disabled_user: "This account is disabled.",
	sso_identity_conflict:
		"This email is linked to a different identity. Ask an admin to reset SSO access.",
};

const FIELD_IDS: Record<string, string> = {
	username: "login-username",
	password: "login-password",
};

export function LoginPage({ next }: { next?: string }) {
	const navigate = useNavigate();
	const qc = useQueryClient();
	const search = useSearch({ strict: false }) as { sso_error?: unknown };
	const initialSsoError =
		typeof search.sso_error === "string" ? search.sso_error : null;
	const [ssoError, setSsoError] = useState<string | null>(initialSsoError);
	const {
		data: state,
		isPending: authPending,
		isError: authFailed,
		refetch: refetchAuth,
		isFetching: authRefetching,
	} = useQuery(authStateQuery);
	const ssoProviders = state?.sso_providers ?? [];
	const ssoAlert = ssoError
		? (SSO_ERROR_COPY[ssoError] ?? SSO_ERROR_COPY.sso_failed)
		: null;
	const siteKey = state?.turnstile_site_key ?? null;
	const passwordLoginOff = state?.password_login === false;
	const blocked = authPending || authFailed;
	const [token, setToken] = useState<string | null>(null);
	const [resetKey, setResetKey] = useState(0);
	const [error, setError] = useState<string | null>(null);
	const form = useForm<
		z.input<typeof loginRequest>,
		unknown,
		z.output<typeof loginRequest>
	>({
		resolver: zodResolver(loginRequest),
		defaultValues: { username: "", password: "" },
	});
	const errors = form.formState.errors;
	const submit = form.handleSubmit(
		async (values) => {
			setError(null);
			setSsoError(null);
			form.clearErrors("root");
			try {
				await login({ ...values, turnstile_token: token ?? undefined });
				qc.removeQueries({
					predicate: (query) => query.queryKey[0] !== qk.authState[0],
				});
				await navigate({ href: safeNext(next) });
			} catch (err) {
				setToken(null);
				setResetKey((k) => k + 1);
				if (err instanceof ApiError && err.code === "password_login_disabled") {
					setError("Password sign-in is disabled. Use SSO.");
					void qc.invalidateQueries({ queryKey: qk.authState });
				} else if (err instanceof ApiError && err.status === 401) {
					setError("Invalid username or password");
				} else if (err instanceof ApiError && err.status === 429) {
					setError("Too many attempts, try again in a minute");
				} else {
					applyServerIssues(form, err);
				}
			}
		},
		(submitErrors) => {
			focusFirstInvalidField(FIELD_IDS, (name) => name in submitErrors);
		},
	);
	return (
		<AuthLayout
			title="Sign in to Hookflare"
			description="Welcome back — sign in to manage webhook delivery."
		>
			{authPending ? <p role="status">Loading…</p> : null}
			{authFailed ? (
				<div
					role="alert"
					className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-failure-surface px-4 py-3 text-sm text-failure"
				>
					<p>Could not load sign-in state. Check your connection.</p>
					<Button
						variant="outline"
						disabled={authRefetching}
						onClick={() => void refetchAuth()}
					>
						Retry
					</Button>
				</div>
			) : null}
			{ssoProviders.length > 0 ? (
				<div className="mb-5 space-y-4">
					{ssoProviders.map((p) => (
						<SsoButton
							key={p.id}
							providerId={p.id}
							name={p.name}
							next={next ?? "/"}
						/>
					))}
					{passwordLoginOff ? null : (
						<div className="flex items-center gap-3">
							<Separator className="flex-1" />
							<span className="text-sm text-muted-foreground">or</span>
							<Separator className="flex-1" />
						</div>
					)}
				</div>
			) : null}
			{ssoAlert ? (
				<Alert variant="destructive" className="mb-5">
					<AlertDescription>{ssoAlert}</AlertDescription>
				</Alert>
			) : null}
			{error && (
				<Alert variant="destructive" className="mb-5">
					<AlertDescription>{error}</AlertDescription>
				</Alert>
			)}
			{passwordLoginOff ? null : (
				<form onSubmit={submit} className="space-y-5">
					<FormField htmlFor="login-username" label="Username">
						<Input
							id="login-username"
							autoComplete="username"
							{...form.register("username")}
						/>
						<FieldError message={errors.username?.message} />
					</FormField>
					<PasswordField
						id="login-password"
						label="Password"
						autoComplete="current-password"
						{...form.register("password")}
					>
						<FieldError message={errors.password?.message} />
					</PasswordField>
					{blocked ? null : (
						<TurnstileWidget
							siteKey={siteKey}
							action="login"
							onToken={setToken}
							resetKey={resetKey}
						/>
					)}
					<FieldError message={errors.root?.message} />
					<Button
						type="submit"
						className="mt-2 h-11 w-full"
						disabled={
							form.formState.isSubmitting ||
							blocked ||
							(siteKey !== null && token === null)
						}
					>
						{form.formState.isSubmitting ? "Signing in…" : "Sign in"}
					</Button>
				</form>
			)}
		</AuthLayout>
	);
}
