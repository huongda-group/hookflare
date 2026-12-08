import type { SsoAllowlist, SsoProvider } from "@hookflare/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { qk } from "@/lib/queries/keys";

export function useSsoProviders() {
	return useQuery({
		queryKey: qk.ssoProviders.all,
		queryFn: () => api.get<{ data: SsoProvider[] }>("/sso-providers"),
	});
}

export function useSsoAllowlist(id: string) {
	return useQuery({
		queryKey: qk.ssoProviders.emails(id),
		queryFn: () => api.get<SsoAllowlist>(`/sso-providers/${id}/emails`),
		enabled: id !== "",
	});
}

function useInvalidateSso() {
	const qc = useQueryClient();
	return () =>
		Promise.all([
			qc.invalidateQueries({ queryKey: qk.ssoProviders.all }),
			qc.invalidateQueries({ queryKey: qk.authState }),
		]);
}

export function useCreateSsoProvider() {
	const invalidate = useInvalidateSso();
	return useMutation({
		mutationFn: (body: Record<string, unknown>) =>
			api.post<SsoProvider>("/sso-providers", body),
		onSuccess: () => invalidate(),
	});
}

export function usePatchSsoProvider(id: string) {
	const invalidate = useInvalidateSso();
	return useMutation({
		mutationFn: (body: Record<string, unknown>) =>
			api.patch<SsoProvider>(`/sso-providers/${id}`, body),
		onSuccess: () => invalidate(),
	});
}

export function useDeleteSsoProvider(id: string) {
	const invalidate = useInvalidateSso();
	return useMutation({
		mutationFn: (body?: Record<string, unknown>) =>
			api.delete(`/sso-providers/${id}`, body),
		onSuccess: () => invalidate(),
	});
}

export function usePutSsoAllowlist(id: string) {
	const qc = useQueryClient();
	const invalidate = useInvalidateSso();
	return useMutation({
		mutationFn: (body: Record<string, unknown>) =>
			api.put<SsoAllowlist>(`/sso-providers/${id}/emails`, body),
		onSuccess: (data) => {
			qc.setQueryData(qk.ssoProviders.emails(id), data);
			void invalidate();
		},
	});
}
