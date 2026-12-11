import type {
	IngressOutcome,
	IngressRequest,
	IngressRequestSummary,
	Page,
} from "@hookflare/shared";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { qk } from "./keys";

export type RequestFilters = {
	project_id: string;
	source_id?: string;
	outcome?: IngressOutcome[];
	event_id?: string;
	from?: number;
	to?: number;
};

export function useRequestsPage(f: RequestFilters) {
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
