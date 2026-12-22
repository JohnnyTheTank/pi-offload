/** Model lookup for SDK hosts: `resolveModelSpec` of the core, for pi's own model type. */
import { resolveModelSpec as resolve } from "../core/model-spec.ts";
import type { ThinkingLevel } from "../core/types.ts";
import type { AnyModel } from "./types.ts";

/** Resolves a spec string with a model lookup (ModelRegistry.find or ModelRuntime.getModel). */
export function resolveModelSpec(
	spec: string,
	find: (provider: string, id: string) => AnyModel | undefined,
): { model: AnyModel; thinkingLevel?: ThinkingLevel } {
	return resolve(spec, find);
}
