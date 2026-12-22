// Offload's settings: the kind's Settings part, and the form that makes one for a place. A change writes its own field.

import { Stack } from "@earendil-works/elanor-react";
import type { ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	CheckRow,
	ErrorLine,
	type MakeProps,
	RowList,
	RowNote,
	SwitchRow,
	type ThingSettingsProps,
	useAction,
	useMakeState,
	useMessages,
	useOverriddenStart,
	useWatch,
} from "@earendil-works/pi-roam/v1/web";
import { LimitRow } from "@earendil-works/pi-roam/v1/web/harness";
import { ModelPicker, useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { useState } from "react";
import { changed, DEFAULTS, OffloadKind, type Settings, type SettingsChange, TIERS } from "./contract.ts";
import { messages } from "./messages.ts";

type Props = MakeProps<SettingsChange>;

/** The Settings part: shown to a reader, changed by a person with Edit. */
export function OffloadSettings({ held, readOnly, workspace }: ThingSettingsProps<typeof OffloadKind>) {
	const settings = useWatch(held.can.read?.settings);
	const edit = readOnly ? undefined : held.can.edit;
	const action = useAction(held);
	if (settings === undefined) return null;
	return (
		<Stack aria-busy={action.pending} data-offload-settings gap="xxSmall">
			<Rows
				onChange={edit && ((change) => void action.overlap((ctx) => edit.set(change, ctx)))}
				settings={settings}
				workspace={workspace}
			/>
			<ErrorLine text={action.error} />
		</Stack>
	);
}

/** The make form, from the settings of the thing it overrides when there is one. */
export function OffloadMake({ overrides, ...props }: Props) {
	return overrides === undefined ? <Form {...props} start={DEFAULTS} /> : <FromThing {...props} thing={overrides} />;
}

function FromThing({ thing, ...props }: Props & { readonly thing: ThingId }) {
	const { start } = useOverriddenStart(OffloadKind, props.workspace, thing, READ, (data) => data.settings, DEFAULTS);
	return start === undefined ? null : <Form {...props} start={start} />;
}

const READ = ["settings"] as const;

function Form({ blocked, onState, prefill, start, workspace }: Props & { readonly start: Settings }) {
	const [settings, setSettings] = useState<Settings>(() => changed(start, prefill ?? {}));
	useMakeState(onState, () => ({ kind: "ready", input: settings }), [settings]);
	return (
		<Rows
			onChange={blocked ? undefined : (change) => setSettings((now) => changed(now, change))}
			row={CheckRow}
			settings={settings}
			workspace={workspace}
		/>
	);
}

/** A nested stack is as wide as its content otherwise. */
const FULL = { width: "100%" } as const;

/** The rows; read only without `onChange`. */
function Rows({
	settings,
	workspace,
	onChange,
	row: Row = SwitchRow,
}: {
	readonly settings: Settings;
	readonly workspace: WorkspaceId;
	readonly onChange: ((change: SettingsChange) => void) | undefined;
	readonly row?: typeof CheckRow;
}) {
	const { t } = useMessages(messages);
	const models = useSessionModels(workspace, "new");
	const rows = models.kind === "ready" ? models.rows : undefined;
	return (
		<>
			<RowNote>{t("note")}</RowNote>
			<RowList>
				<Row
					checked={settings.enabled}
					data={{ "data-offload-enabled": "" }}
					label={t("enabled")}
					onChange={onChange && ((enabled) => onChange({ enabled }))}
				/>
				<LimitRow
					data={{ "data-offload-concurrent": "" }}
					description={t("maxConcurrentNote")}
					format={String}
					label={t("maxConcurrent")}
					onPick={onChange && ((maxConcurrent) => onChange({ maxConcurrent }))}
					presets={[1, 2, 3, 4, 6, 8, 12]}
					value={settings.maxConcurrent}
				/>
				<LimitRow
					data={{ "data-offload-timeout": "" }}
					description={t("timeoutNote")}
					format={(count) => (count === 0 ? t("noLimit") : t("minutes", count))}
					label={t("timeout")}
					onPick={onChange && ((timeoutMinutes) => onChange({ timeoutMinutes }))}
					presets={[0, 15, 30, 60, 120, 240]}
					value={settings.timeoutMinutes}
				/>
			</RowList>
			<RowNote>{t("modelsNote")}</RowNote>
			{TIERS.map((tier) => (
				<Stack data-offload-tier={tier} gap="xxSmall" key={tier} style={FULL}>
					<RowNote>{t(tier)}</RowNote>
					<RowList>
						<ModelPicker
							models={rows}
							onChange={onChange && ((model) => onChange({ models: { [tier]: model } }))}
							onNone={onChange && (() => onChange({ models: { [tier]: null } }))}
							value={settings.models[tier]}
							variant="rows"
						/>
					</RowList>
				</Stack>
			))}
		</>
	);
}
