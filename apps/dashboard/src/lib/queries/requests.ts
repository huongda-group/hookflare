import {
	INGRESS_OUTCOMES,
	type IngressOutcome,
	type IngressRequest,
	type IngressRequestSummary,
	type Page,
} from "@hookflare/shared";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { api } from "../api";
import { qk } from "./keys";

export const requestsSearch = z.object({
	project_id: z.string().optional().catch(undefined),
	source_id: z.string().optional().catch(undefined),
	outcome: z.array(z.enum(INGRESS_OUTCOMES)).optional().catch(undefined),
	event_id: z.string().optional().catch(undefined),
	from: z.coerce.number().optional().catch(undefined),
	to: z.coerce.number().optional().catch(undefined),
});
export type RequestsSearch = z.infer<typeof requestsSearch>;

export type RequestsQuery = {
	project_id: string;
	source_id?: string;
	outcome?: IngressOutcome[];
	event_id?: string;
	from?: number;
	to?: number;
};

export function useRequestsPage(f: RequestsQuery) {
	return useInfiniteQuery({
		queryKey: qk.requests.list(f),
		queryFn: ({ pageParam }) =>
			api.get<Page<IngressRequestSummary>>("/requests", {
				...f,
				limit: 50,
				cursor: pageParam,
			}),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (last) => last.next_cursor ?? undefined,
	});
}

export function useRequest(id: string, projectId: string) {
	return useQuery({
		queryKey: qk.requests.one(id, projectId),
		queryFn: () =>
			api.get<IngressRequest>(`/requests/${id}`, { project_id: projectId }),
	});
}
