import { cn } from "cn";
import { buttonVariants } from "@/components/ui/button";
import { safeNext } from "@/lib/next";

export function SsoButton({
	displayName,
	next,
}: {
	displayName: string;
	next: string;
}) {
	const href = `/api/admin/v1/auth/sso/start?next=${encodeURIComponent(safeNext(next))}`;
	return (
		<a
			href={href}
			className={cn(buttonVariants({ variant: "outline" }), "h-11 w-full")}
		>
			Sign in with {displayName}
		</a>
	);
}
