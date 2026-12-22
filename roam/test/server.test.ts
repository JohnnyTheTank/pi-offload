// The settings on the server: what a new one starts with, that a change keeps the rest, and who may change them.
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { ids, type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { DEFAULTS, OffloadKind } from "../src/contract.ts";
import { offloadPlugin } from "../src/plugin.ts";
import offloadServer from "../src/server.ts";
import { ROOT } from "./helpers.ts";

let k: KindServer<typeof OffloadKind>;
beforeEach(async () => {
	k = await kindServer({ name: offloadPlugin.name, root: ROOT, server: offloadServer }, OffloadKind, context);
});
afterEach(() => k.close());

it("starts with the defaults and changes one field at a time", async () => {
	const ann = await k.person("Ann");
	// Pi has the seeded one; this one overrides it.
	const place = await k.workspace(ids.session("s1"));
	const thing = await k.thingIn(place);
	await k.role(place, thing, { kind: "person", person: ann.person }, "editor");
	await k.holding(ann, place, thing, async (ref, ctx) => {
		await until(ref.settings!, (now) => now?.maxConcurrent === DEFAULTS.maxConcurrent, within("the defaults", ctx));
		const model = { provider: "p1", model: "m1", thinking: "low" } as never;
		await ref.set!({ models: { fast: model } }, ctx);
		await ref.set!({ maxConcurrent: 2, models: { strong: model } }, ctx);
		const now = await until(ref.settings!, (value) => value?.maxConcurrent === 2, within("the change", ctx));
		assert.deepEqual(now, { ...DEFAULTS, maxConcurrent: 2, models: { fast: model, standard: null, strong: model } });
		await assert.rejects(ref.set!({ maxConcurrent: 0 }, ctx));
	});
});

it("lets a Viewer read them only", async () => {
	const ann = await k.person("Ann");
	// Pi has the seeded one; this one overrides it.
	const place = await k.workspace(ids.session("s1"));
	const thing = await k.thingIn(place);
	await k.role(place, thing, { kind: "person", person: ann.person }, "viewer");
	await k.holding(ann, place, thing, async (ref, ctx) => {
		await until(ref.settings!, (now) => now?.enabled === true, within("the settings", ctx));
		assert.equal(ref.set, undefined);
	});
});
