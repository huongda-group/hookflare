import {
	DELIVERY_STATUS_VALUES,
	type DeliveryStatusValue,
} from "@hookflare/shared";
import { ChevronDownIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export function StatusFilter({
	value,
	onChange,
}: {
	value?: DeliveryStatusValue[];
	onChange: (next: DeliveryStatusValue[] | undefined) => void;
}) {
	const selected = new Set(value ?? []);
	const toggle = (s: DeliveryStatusValue) => {
		const next = new Set(selected);
		if (next.has(s)) next.delete(s);
		else next.add(s);
		onChange(next.size ? [...next] : undefined);
	};
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button type="button" variant="outline">
					{selected.size ? `Status · ${selected.size}` : "Status"}
					<ChevronDownIcon className="size-4 opacity-50" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" className="w-60">
				{DELIVERY_STATUS_VALUES.map((s) => (
					<DropdownMenuCheckboxItem
						key={s}
						checked={selected.has(s)}
						onSelect={(e) => e.preventDefault()}
						onCheckedChange={() => toggle(s)}
					>
						{s.replace("_", " ")}
					</DropdownMenuCheckboxItem>
				))}
				<DropdownMenuSeparator />
				<p className="px-2 py-1.5 text-xs text-muted-foreground">
					Matches any delivery in the event's history, which can differ from the
					latest summary.
				</p>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
