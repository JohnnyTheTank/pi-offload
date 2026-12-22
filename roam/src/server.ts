// The settings on the server: one value per thing, which the base stores and removes with it.

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { changed, DEFAULTS, OffloadKind, Settings } from "./contract.ts";
import { offloadPlugin } from "./plugin.ts";

const Stored = offloadPlugin.thingValue(OffloadKind, "settings", {
	version: 1,
	schema: Settings,
	empty: DEFAULTS,
});

export default defineFacet((host) => {
	thingServer(host, OffloadKind, {
		values: [Stored],
		implement: ({ thing, self }) => {
			const settings = Stored.at(self, thing);
			return {
				settings: () => settings.value,
				set: async (change, ctx) => {
					await settings.update((now) => changed(now, change), ctx);
					return null;
				},
			};
		},
		making: async ({ thing, input }, ctx) => {
			await Stored.start(thing, changed(DEFAULTS, input), ctx);
		},
	});
});
