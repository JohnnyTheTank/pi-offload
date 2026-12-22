// The kind `offload.tasks.tools`: whether the agents of a place may start background tasks, and how those run. One is
// seeded in Pi, so every session has it; a nearer one overrides it.

import {
	admin,
	bool,
	editor,
	type IdOf,
	int,
	method,
	nul,
	obj,
	opt,
	type Static,
	union,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { AgentTools, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { messages } from "./messages.ts";
import { offloadPlugin } from "./plugin.ts";

/** The model of a tier; `null`: the agent's own. */
const TierModel = union([ModelChoice, nul()]);

/** The models by tier. */
const Tiers = obj({ fast: TierModel, standard: TierModel, strong: TierModel });

/** How the tasks run. */
export const Settings = obj({
	enabled: bool(),
	/** Tasks that work at once; more wait. */
	maxConcurrent: int({ min: 1, max: 16 }),
	/** Working time of a run in minutes before it is asked to wrap up; 0: no limit. */
	timeoutMinutes: int({ min: 0, max: 1440 }),
	models: Tiers,
});
export type Settings = Static<typeof Settings>;

/** The tiers, cheapest first. */
export const TIERS = ["fast", "standard", "strong"] as const;
export type Tier = (typeof TIERS)[number];

export const DEFAULTS: Settings = {
	enabled: true,
	maxConcurrent: 4,
	timeoutMinutes: 0,
	models: { fast: null, standard: null, strong: null },
};

/** Settings to change: a field left out stays. */
export const SettingsChange = obj({
	enabled: opt(bool()),
	maxConcurrent: opt(int({ min: 1, max: 16 })),
	timeoutMinutes: opt(int({ min: 0, max: 1440 })),
	models: opt(obj({ fast: opt(TierModel), standard: opt(TierModel), strong: opt(TierModel) })),
});
export type SettingsChange = Static<typeof SettingsChange>;

/** `settings` with `change` in it. */
export function changed(settings: Settings, { models, ...change }: SettingsChange): Settings {
	return { ...settings, ...change, models: { ...settings.models, ...models } };
}

export const OffloadKind = offloadPlugin.thing("tools", {
	implements: AgentTools,
	version: 1,
	// It changes what agents may do, so a session's own agents do not.
	make: { atLeast: { people: editor, agents: admin } },
	override: true,
	state: { settings: Settings },
	methods: { set: method(SettingsChange, nul()) },
	ticks: {
		use: { label: messages.message("tickUse"), for: "agents", gives: ["read"], atLeast: viewer },
		read: { label: messages.message("tickRead"), gives: ["settings"], atLeast: viewer },
		edit: {
			label: messages.message("tickEdit"),
			gives: ["read", "set"],
			atLeast: { people: editor, agents: admin },
		},
	},
	input: SettingsChange,
	seed: { name: "Offload", input: {} },
});

export type OffloadId = IdOf<typeof OffloadKind>;
