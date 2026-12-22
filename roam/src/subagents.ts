// A task's subagent as Pi Roam knows it: registered with the session's agent, so it has its name, model, folder and
// tools in the session's settings, and people see and open it in the page's list of subagents.

import { type Context, invalid, until, withTicks } from "@earendil-works/pi-roam/v1";
import {
	type ConversationKey,
	conversationKey,
	type InputAuthor,
	inputDraft,
	type ModelChoice,
} from "@earendil-works/pi-roam/v1/harness";
import { AgentDoc, type ConversationId, chord, type Tx } from "@earendil-works/pi-roam/v1/worker";
import type {
	KnownSettings,
	OpenHarness,
	SessionObjects,
	SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import type { ChildSetup, HostHooks, Outgoing } from "./engine/index.js";
import { offloadPlugin } from "./plugin.ts";

/** What every subagent keeps, whatever its agent allows. */
export const TASK_TOOLS = ["watch", "ask_question", "scratchpad_write", "scratchpad_read"];
/** Offered to subagents that name them; the others have a shell. */
export const SEARCH_TOOLS = ["grep", "find", "ls"];
/** Of no use to the main agent, which is offered every direct tool. */
const NOT_FOR_MAIN = ["watch", "ask_question", ...SEARCH_TOOLS];
/** Leaves room for what is added when a name is taken (Pi Roam's limit is 200). */
const NAME_MAX = 120;

/** What the hooks act through. Read at each use: Pi Roam replaces them while a session runs. */
export type Session = {
	readonly settings: Parameters<typeof until<SessionSettings | undefined | null>>[0];
	harness(): OpenHarness | undefined;
	objects(): SessionObjects | undefined;
};

/** Sets which direct tools the model is not offered in a conversation. What was added to them stays. */
async function hide(tx: Tx, conversation: ConversationId, tools: readonly string[]): Promise<void> {
	const agent = await tx.doc(AgentDoc, conversation);
	const now = agent.modelTools;
	// An array is a selection of its own (another plugin's): it names what is offered.
	if (Array.isArray(now)) return;
	const ours = new Set([...NOT_FOR_MAIN]);
	const remove = [...(now?.remove ?? []).filter((name) => !ours.has(name)), ...tools];
	if (remove.join() !== (now?.remove ?? []).join()) agent.modelTools = { ...now, remove };
}

/** The main agent is not offered the subagents' tools. */
export const hideFromMain = (tx: Tx, conversation: ConversationId) => hide(tx, conversation, NOT_FOR_MAIN);

/** The settings, once known. */
async function known(session: Session, context: Context): Promise<KnownSettings> {
	const settings = await until(session.settings, (value) => value !== undefined, context);
	if (!settings?.known) throw invalid("args", "offload: this worker has no session");
	return settings;
}

/** A name no other subagent has that is not archived. */
function freeName({ conversations }: KnownSettings, key: ConversationKey, taskId: string, title: string): string {
	const taken = new Set<string>();
	for (const [other, own] of conversations)
		if (other !== key && own.name !== undefined && own.archived !== true) taken.add(own.name);
	const name = `${taskId} ${title}`.slice(0, NAME_MAX).trim();
	return taken.has(name) ? `${name} (${key})` : name;
}

function modelOf({ model, thinkingLevel }: ChildSetup["spec"]): ModelChoice | undefined {
	if (!model) return undefined;
	// Casts: the ids come from a model choice or the session's own models.
	return { provider: model.provider, model: model.modelId, thinking: thinkingLevel ?? "off" } as ModelChoice;
}

/** How Pi Roam's sessions create subagents and show who a message is from. */
export function hooks(session: Session): Required<HostHooks> {
	return {
		// The worker knows only the models its conversations name.
		loadsModelsOnUse: true,
		async prepare({ conversationId, parentId, taskId, title, cwd, spec }, access, context) {
			const harness = session.harness();
			const objects = session.objects();
			if (!harness || !objects) throw new Error("The session is closing");
			const agent = <T extends "spawn" | "configure" | "archive">(tick: T) => {
				const held = withTicks(objects.agent, tick);
				if (!held) throw new Error(`The session's agents may not ${tick} subagents (ask a person)`);
				return held;
			};
			const conversation = conversationKey(conversationId as unknown as ConversationId);
			const main = conversationKey(parentId as unknown as ConversationId);
			const here = await chord((ctx) => harness.location(main, ctx), context);
			if (!here) throw new Error("This session works in no folder, so a task has none either");
			const location = { machine: here.machine, folder: cwd };
			const settings = await known(session, context);
			const own = settings.conversations.get(conversation);
			const model = modelOf(spec);
			if (own?.name === undefined) {
				const name = freeName(settings, conversation, taskId, title);
				const tools = spec.tools && [...new Set([...spec.tools, ...TASK_TOOLS])];
				const added = { conversation, name, location, ...(model && { model }), ...(tools && { tools }) };
				await chord((ctx) => agent("spawn").addAgent(added, ctx), context);
				await until(
					session.settings,
					(now) => now?.known === true && now.conversations.get(conversation)?.name === name,
					context,
				);
			} else {
				// It goes on. Somebody may have put it away; its worktree may be a new folder.
				if (own.archived === true)
					await chord((ctx) => agent("archive").archiveAgent({ conversation, archived: false }, ctx), context);
				if (own.location?.folder !== cwd)
					await chord((ctx) => agent("configure").moveLocation({ conversation, location }, ctx), context);
				const placed = (now: SessionSettings | undefined | null) => {
					const row = now?.known === true ? now.conversations.get(conversation) : undefined;
					return row?.archived !== true && row?.location?.folder === cwd;
				};
				await until(session.settings, placed, context);
			}
			await harness.ready(context);
			// Never on another model than the one chosen.
			if (model && !access.models.getModel(model.provider, model.model))
				throw new Error(`The model ${model.model} is not available in this session`);
			await harness.durable.commit(
				(tx) =>
					hide(
						tx,
						conversationId as unknown as ConversationId,
						SEARCH_TOOLS.filter((name) => !spec.tools?.includes(name)),
					),
				context,
			);
		},
		draft: (message) => {
			const { content, entry } = inputDraft(authorOf(message), message.text, []);
			return { content, entry } as unknown as ReturnType<Required<HostHooks>["draft"]>;
		},
	};
}

/** Who a message is from, as the page and the model are told. */
function authorOf({ to, kind, from, status }: Outgoing): InputAuthor {
	if (!from) return { kind: "plugin", plugin: offloadPlugin.name, name: "Offload" };
	const conversation = conversationKey(from.conversationId as unknown as ConversationId);
	if (to === "task" || kind !== "result") return { kind: "conversation", conversation, name: from.title };
	const outcome = status === "done" ? "answered" : status === "failed" ? "failed" : "stopped";
	return { kind: "subagent", conversation, name: from.title, outcome };
}
