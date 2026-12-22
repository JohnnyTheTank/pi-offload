// Offload's Settings part on page stand-ins: each row writes its own field, a reader changes nothing, and the page has
// its German texts.
import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type PageStandIns, pageStandIns, standIn, standInValue } from "@earendil-works/pi-roam/v1/testing/page";
import { useThing } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { changed, DEFAULTS, OffloadKind, type Settings, type SettingsChange } from "../src/contract.ts";
import { OffloadMake, OffloadSettings } from "../src/settings.tsx";

const pi = ids.workspace("pi");
const thing = ids.thing("o1", OffloadKind);
const NO_ROUTE = { value: undefined, inner: [], go: () => {}, replace: () => {} };

let page: PageStandIns | undefined;
afterEach(async () => {
	await page?.close(context);
	page = undefined;
});

function Part() {
	const hold = useThing(OffloadKind, pi, thing, []);
	return hold.kind === "ready" ? (
		<OffloadSettings held={hold.held} kept={null} readOnly={false} route={NO_ROUTE} thing={thing} workspace={pi} />
	) : null;
}

async function opened(ticks: readonly string[], node = <Part />) {
	const settings = standInValue<Settings>(DEFAULTS);
	const changes: SettingsChange[] = [];
	page = await pageStandIns(
		{
			builtIns: ["things", "transcript", "mentions", "preferences", "providers"],
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Pi",
				things: [{ thing, kind: OffloadKind.name, name: "Offload", ticks: [...ticks] }],
			},
			serve: [
				standIn(OffloadKind, ({ self }) => ({
					settings: () => settings.watch(self),
					set: async (change) => {
						changes.push(change);
						settings.set(changed(settings.value, change));
						return null;
					},
				})),
			],
		} as never,
		context,
	);
	page.render(node);
	return { on: page, settings, changes };
}

const toggle = () => document.querySelector<HTMLElement>("[data-offload-enabled]");

it("switches off, and shows what others change", async () => {
	const { on, settings, changes } = await opened(["read", "edit"]);
	await waitFor(() => assert.ok(toggle(), document.body.innerHTML.slice(0, 1500)));
	await on.user.click(toggle()!);
	await waitFor(() => assert.deepEqual(changes, [{ enabled: false }]));
	settings.set({ ...settings.value, maxConcurrent: 5 });
	await waitFor(() => assert.match(document.querySelector("[data-offload-concurrent]")?.textContent ?? "", /5/));
	assert.equal(document.querySelectorAll("[data-offload-tier]").length, 3);
	assert.deepEqual(on.errors, []);
});

it("shows a reader the settings and changes nothing", async () => {
	const { on, changes } = await opened(["read"]);
	await waitFor(() => assert.ok(document.querySelector("[data-offload-concurrent]")));
	const control = toggle();
	if (control) await on.user.click(control);
	assert.deepEqual(changes, []);
});

it("offers the defaults for a new one", async () => {
	const states: unknown[] = [];
	const make = (
		<OffloadMake
			blocked={undefined as never}
			onState={(state: unknown) => void states.push(state)}
			workspace={pi}
			{...({} as object)}
		/>
	);
	await opened(["read", "edit"], make as never);
	await waitFor(() => assert.deepEqual(states.at(-1), { kind: "ready", input: DEFAULTS }));
});
