// The page: Offload's look, its Settings part, its make form and its texts. Its subagents are the session's own, so
// Pi Roam's list and tabs show them.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { SmartToyIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { OffloadKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { OffloadMake, OffloadSettings } from "./settings.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, OffloadKind, {
		title: messages.message("kindTitle"),
		icon: SmartToyIcon,
		views: [],
		configuration: true,
		make: { component: OffloadMake },
		settings: { component: OffloadSettings },
		hiddenLine: messages.message("hiddenLine"),
	});
	self.contribute(Translations, messages.translations);
});
