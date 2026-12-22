// Offload on a session's worker: the durable engine's tasks, hooks and prompt sections in every conversation (a task
// goes on after a restart, whatever happens to the settings thing), and its tools while the nearest Offload thing the
// agents hold is switched on.

import {
	type Context,
	contribute,
	defineFacet,
	forbidden,
	until,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { conversationId, type ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import * as pi from "@earendil-works/pi-roam/v1/worker";
import {
	againWhen,
	type HarnessPart,
	HarnessPlugins,
	type HeldThing,
	SessionHarness,
	type SessionObjects,
	SessionSettings,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { DEFAULTS, type OffloadId, OffloadKind, type Settings, TIERS } from "./contract.ts";
import { createDurableOffload, type DurableOffloadOptions, type NeutralTool } from "./engine/index.js";
import { offloadPlugin } from "./plugin.ts";
import { hideFromMain, hooks } from "./subagents.ts";

type Held = HeldThing<typeof OffloadKind>;
type Config = Extract<NonNullable<DurableOffloadOptions["config"]>, () => unknown>;

/** A model choice as the engine's settings spell it. */
const spec = ({ provider, model, thinking }: ModelChoice) => `${provider}/${model}:${thinking}`;

/** The engine's settings from the thing's. Without a thing, or switched off, the main agent is told nothing of tasks. */
function configOf(settings: Settings | undefined): ReturnType<Config> {
	const { enabled, maxConcurrent, timeoutMinutes, models } = settings ?? { ...DEFAULTS, enabled: false };
	return {
		delegationPrompt: enabled,
		maxConcurrent,
		timeoutMinutes,
		models: Object.fromEntries(TIERS.flatMap((tier) => (models[tier] ? [[tier, spec(models[tier])]] : []))),
	};
}

export default defineFacet((host) => {
	contribute(host, offloadPlugin.id("tasks"), (self) => {
		const settings = self.registry(SessionSettings);
		const harness = self.registry(SessionHarness);
		let objects: SessionObjects | undefined;
		// The thing in effect: the nearest one held. A tool made from another one refuses.
		let nearest: Held | undefined;
		let current: Settings | undefined;

		const offload = createDurableOffload(
			// Casts here and below: the engine is typed by the pi-durable it is developed with, and runs on Pi Roam's.
			{ durable: pi, withAbortSignal } as unknown as Parameters<typeof createDurableOffload>[0],
			{
				config: () => configOf(current),
				host: hooks({ settings, harness: () => harness.value, objects: () => objects }),
			},
		);
		self.contribute(HarnessPlugins, [
			pi.defineExtension({ name: offloadPlugin.id("tasks"), ...(offload.parts as object) }),
		]);

		thingHarness(self, OffloadKind, (things, now) => {
			nearest = things.at(-1);
			const held = nearest;
			const use = held && withTicks(held.ref, "use");
			current = use?.settings.value;
			const effect: NonNullable<HarnessPart["effect"]> = async (h, context) => {
				objects = now;
				const main = settings.value?.known === true ? conversationId(settings.value.main) : pi.ROOT_CONVERSATION_ID;
				await h.commit((tx) => hideFromMain(tx, main), context);
			};
			if (!held || !use) return { effect };
			// The part is given again with every change, so the settings the engine reads are never older than its tools.
			const again = againWhen([use.settings], (value) => JSON.stringify(value));
			if (!use.settings.value.enabled) return { effect, again };
			return { effect, again, tools: tools(offload.tools, (context) => check(held, () => nearest?.thing, context)) };
		});
	});
});

/** Refuses a call whose thing is no longer in effect, gives the agents Use no more, or is switched off. */
async function check(held: Held, inEffect: () => OffloadId | undefined, context: Context): Promise<void> {
	// Loading (a link down for a moment, a reload) says nothing about access.
	if (held.ref.state.value.kind === "loading") {
		try {
			await until(held.ref.state, (now) => now.kind !== "loading", context);
		} catch {
			context.abortSignal?.throwIfAborted();
		}
	}
	const use = held.ref.state.value.kind === "live" ? withTicks(held.ref, "use") : undefined;
	if (!use || inEffect() !== held.thing) throw forbidden("offload: background tasks are no longer given here");
	if (!use.settings.value.enabled) throw forbidden("offload: background tasks are switched off here");
}

/** Tools of a running task go on when the switch is turned off: the task does, too. */
const checked = (tool: NeutralTool) => tool.for === "main";

/** The engine's tools as Pi Roam takes them: offered to the model under their own names. */
function tools(all: readonly NeutralTool[], check: (context: Context) => Promise<void>) {
	const found = new Map<string, NeutralTool>();
	// `scratchpad_write` comes twice, with words for the main agent and for a task. A session has one tool of a name;
	// the task's words say all, and both do the same: the engine sees who calls.
	for (const tool of all) if (!found.has(tool.spec.name) || tool.for === "task") found.set(tool.spec.name, tool);
	return [...found.values()].map((tool) => {
		const mainOnly = checked(tool);
		return {
			name: tool.spec.name,
			description: tool.spec.description,
			parameters: tool.spec.parameters as object,
			replay: tool.replay,
			direct: true as const,
			// Not from scripts: their results are messages for the model, and one call has one task.
			callers: ["model"] as const,
			...(mainOnly && { scope: "main" as const }),
			execute: async (args: object, api: pi.ToolExecutionApi, context: Context) => {
				if (mainOnly) await check(context);
				const { text, details } = await tool.run(args, api as never, context);
				// Casts: plain JSON once what is undefined is gone.
				return { output: [{ type: "text" as const, text }], details: JSON.parse(JSON.stringify(details)) };
			},
		};
	});
}
