import { and, asc, count, eq } from "drizzle-orm";
import type { Db } from "../../deps";
import {
	type SsoProviderRow,
	ssoAllowedEmails,
	ssoProviders,
	users,
} from "./schema";

export type SsoProviderWithCounts = SsoProviderRow & {
	allowedEmailCount: number;
	boundUserCount: number;
};

export async function listSsoProviders(
	db: Db,
): Promise<SsoProviderWithCounts[]> {
	const rows = await db
		.select()
		.from(ssoProviders)
		.orderBy(asc(ssoProviders.createdAt))
		.all();
	return Promise.all(
		rows.map(async (row) => {
			const allowedRows = await db
				.select({ n: count() })
				.from(ssoAllowedEmails)
				.where(eq(ssoAllowedEmails.providerId, row.id));
			const boundRows = await db
				.select({ n: count() })
				.from(users)
				.where(eq(users.ssoProviderId, row.id));
			return {
				...row,
				allowedEmailCount: allowedRows[0]!.n,
				boundUserCount: boundRows[0]!.n,
			};
		}),
	);
}

export async function getSsoProvider(
	db: Db,
	id: string,
): Promise<SsoProviderRow | undefined> {
	return db.select().from(ssoProviders).where(eq(ssoProviders.id, id)).get();
}

export async function listEnabledProviderOptions(
	db: Db,
): Promise<{ id: string; name: string }[]> {
	const rows = await db
		.select({ id: ssoProviders.id, name: ssoProviders.name })
		.from(ssoProviders)
		.where(eq(ssoProviders.enabled, true))
		.orderBy(asc(ssoProviders.name))
		.all();
	return rows;
}

export async function listAllowedEmails(
	db: Db,
	providerId: string,
): Promise<string[]> {
	const rows = await db
		.select({ email: ssoAllowedEmails.email })
		.from(ssoAllowedEmails)
		.where(eq(ssoAllowedEmails.providerId, providerId))
		.orderBy(asc(ssoAllowedEmails.email))
		.all();
	return rows.map((r) => r.email);
}

export async function isEmailAllowed(
	db: Db,
	providerId: string,
	email: string,
): Promise<boolean> {
	const [row] = await db
		.select({ email: ssoAllowedEmails.email })
		.from(ssoAllowedEmails)
		.where(
			and(
				eq(ssoAllowedEmails.providerId, providerId),
				eq(ssoAllowedEmails.email, email),
			),
		)
		.limit(1)
		.all();
	return row !== undefined;
}
