import { ChevronDownIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { FormField } from "@/components/FormField";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { fromLocalInput, toLocalInput } from "@/lib/time";

type Range = { from?: number; to?: number };
type Mode = "any" | "1h" | "24h" | "7d" | "custom";

const PRESET_MS: Record<"1h" | "24h" | "7d", number> = {
	"1h": 3_600_000,
	"24h": 86_400_000,
	"7d": 604_800_000,
};

const TRIGGER_LABEL: Record<Mode, string> = {
	any: "Any time",
	"1h": "Last 1h",
	"24h": "Last 24h",
	"7d": "Last 7d",
	custom: "Custom",
};

const OPTIONS: { mode: Mode; label: string }[] = [
	{ mode: "any", label: "Any time" },
	{ mode: "1h", label: "Last 1h" },
	{ mode: "24h", label: "Last 24h" },
	{ mode: "7d", label: "Last 7d" },
	{ mode: "custom", label: "Custom range…" },
];

const toDraft = (ms?: number) => (ms === undefined ? "" : toLocalInput(ms));

function deriveMode(
	from: number | undefined,
	to: number | undefined,
	preset: { mode: Mode; from: number } | null,
	pickingCustom: boolean,
): Mode {
	if (from === undefined && to === undefined)
		return pickingCustom ? "custom" : "any";
	if (preset && to === undefined && preset.from === from) return preset.mode;
	return "custom";
}

export function EventTimeFilter({
	from,
	to,
	onChange,
	now = Date.now,
}: Range & { onChange: (r: Range) => void; now?: () => number }) {
	const [preset, setPreset] = useState<{ mode: Mode; from: number } | null>(
		null,
	);
	const [pickingCustom, setPickingCustom] = useState(false);
	const [fromDraft, setFromDraft] = useState(toDraft(from));
	const [toDraftValue, setToDraftValue] = useState(toDraft(to));

	const mode = deriveMode(from, to, preset, pickingCustom);

	useEffect(() => {
		setFromDraft(toDraft(from));
	}, [from]);
	useEffect(() => {
		setToDraftValue(toDraft(to));
	}, [to]);

	const select = (next: Mode) => {
		setPickingCustom(next === "custom");
		if (next === "custom") {
			setPreset(null);
			return;
		}
		if (next === "any") {
			setPreset(null);
			return onChange({ from: undefined, to: undefined });
		}
		const start = now() - PRESET_MS[next];
		setPreset({ mode: next, from: start });
		onChange({ from: start, to: undefined });
	};

	const applyRange = () => {
		setPickingCustom(false);
		setPreset(null);
		onChange({
			from: fromLocalInput(fromDraft),
			to: fromLocalInput(toDraftValue),
		});
	};

	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button type="button" variant="outline">
						{TRIGGER_LABEL[mode]}
						<ChevronDownIcon className="size-4 opacity-50" />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start">
					<DropdownMenuRadioGroup
						value={mode}
						onValueChange={(v) => select(v as Mode)}
					>
						{OPTIONS.map((o) => (
							<DropdownMenuRadioItem key={o.mode} value={o.mode}>
								{o.label}
							</DropdownMenuRadioItem>
						))}
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
			{mode === "custom" && (
				<fieldset className="order-last flex basis-full flex-wrap items-end gap-2">
					<legend className="sr-only">Custom time range</legend>
					<FormField htmlFor="range-from" label="From" labelClassName="text-xs">
						<Input
							id="range-from"
							type="datetime-local"
							value={fromDraft}
							onChange={(e) => setFromDraft(e.target.value)}
						/>
					</FormField>
					<FormField htmlFor="range-to" label="To" labelClassName="text-xs">
						<Input
							id="range-to"
							type="datetime-local"
							value={toDraftValue}
							onChange={(e) => setToDraftValue(e.target.value)}
						/>
					</FormField>
					<Button type="button" size="sm" onClick={applyRange}>
						Apply range
					</Button>
				</fieldset>
			)}
		</>
	);
}
