import { createFileRoute } from "@tanstack/react-router";
import { useActiveProject } from "@/lib/project-selection";
import { requestsSearch } from "@/lib/queries/requests";
import { RequestsPage } from "@/pages/RequestsPage";

export const Route = createFileRoute("/requests/")({
	staticData: { pageTitle: "Requests" },
	validateSearch: requestsSearch,
	component: function RequestsRoute() {
		const search = Route.useSearch();
		const navigate = Route.useNavigate();
		const { projectId } = useActiveProject();
		return projectId ? (
			<RequestsPage
				projectId={projectId}
				search={search}
				setSearch={(s) => navigate({ search: (prev) => ({ ...prev, ...s }) })}
			/>
		) : /* istanbul ignore next -- @preserve */ null;
	},
});
