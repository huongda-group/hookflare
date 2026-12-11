import type { ResourceKind } from "./resource-options";

export const qk = {
	me: ["me"] as const,
	authState: ["auth-state"] as const,
	settings: ["settings"] as const,
	overview: (q: object) => ["overview", q] as const,
	resourceOptions: (kind: ResourceKind, projectId?: string) =>
		["resource-options", kind, projectId ?? null] as const,
	projects: {
		all: ["projects"] as const,
		list: (q: object) => ["projects", "list", q] as const,
		one: (id: string) => ["projects", id] as const,
	},
	destinations: {
		all: ["destinations"] as const,
		list: (q: object) => ["destinations", "list", q] as const,
		one: (id: string, projectId: string) =>
			["destinations", id, projectId] as const,
		stats: (q: object) => ["destinations", "stats", q] as const,
		tests: (id: string, projectId: string) =>
			["destinations", id, projectId, "tests"] as const,
	},
	sources: {
		all: ["sources"] as const,
		list: (q: object) => ["sources", "list", q] as const,
		one: (id: string, projectId: string) => ["sources", id, projectId] as const,
	},
	events: {
		all: ["events"] as const,
		list: (q: object) => ["events", "list", q] as const,
		one: (id: string, projectId: string) => ["events", id, projectId] as const,
	},
	requests: {
		all: ["requests"] as const,
		list: (q: object) => ["requests", "list", q] as const,
		one: (id: string, projectId: string) =>
			["requests", id, projectId] as const,
	},
	failures: {
		all: ["failures"] as const,
		list: (q: object) => ["failures", "list", q] as const,
	},
	alerts: {
		all: ["alerts"] as const,
		list: (q: object) => ["alerts", "list", q] as const,
		one: (id: string, scope: object | null) => ["alerts", id, scope] as const,
	},
	archives: { list: (q: object) => ["archives", "list", q] as const },
	backups: { summary: ["backups", "summary"] as const },
	alertChannels: { all: ["alert-channels"] as const },
	users: { all: ["users"] as const },
	ssoProviders: {
		all: ["sso-providers"] as const,
		policy: ["sso-providers", "policy"] as const,
		emails: (id: string) => ["sso-providers", id, "emails"] as const,
	},
	audit: { list: (q: object) => ["audit", q] as const },
};
