import { cn } from "cn";
import { buttonVariants } from "@/components/ui/button";
import { safeNext } from "@/lib/next";

export function SsoButton({
	providerId,
	name,
	next,
}: {
	providerId: string;
	name: string;
	next: string;
}) {
	const href = `/api/admin/v1/auth/sso/${encodeURIComponent(providerId)}/start?next=${encodeURIComponent(safeNext(next))}`;
	return (
		<a
			href={href}
			className={cn(buttonVariants({ variant: "outline" }), "h-11 w-full")}
		>
			Sign in with {name}
		</a>
	);
}
