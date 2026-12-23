import path from "node:path";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { Task } from "../src/core/types.ts";
import { offloadVersion, olderThan, otherDelegationTools } from "../src/extension/doctor.ts";
import { createSubagentUi, DialogQueue } from "../src/extension/ui-proxy.ts";
import { cliCapabilityFlags, cliPrintMode, runtimeOf, temporaryExtensionPaths } from "../src/sdk/compat.ts";

describe("doctor helpers", () => {
	it("knows its own version", () => {
		expect(offloadVersion()).toMatch(/^\d+\.\d+\.\d+/);
	});

	it("compares versions by number, not by text", () => {
		expect(olderThan("1.9.1", "1.10.0")).toBe(true);
		expect(olderThan("1.10.0", "1.10.0")).toBe(false);
		expect(olderThan("1.11.0-beta.1", "1.10.0")).toBe(false);
		expect(olderThan("2.0", "1.10.0")).toBe(false);
	});

	it("finds tools of other subagent extensions, but not its own", () => {
		const tools = [
			{ name: "delegate" },
			{ name: "task_status" },
			{ name: "subagent", sourceInfo: { path: "/ext/pi-subagents/index.js" } },
			{ name: "Agent" },
		];
		expect(otherDelegationTools(tools)).toEqual(["subagent (/ext/pi-subagents/index.js)", "Agent"]);
	});
});

describe("subagent UI proxy", () => {
	const task = { id: "t2", title: "Deploy" } as Task;

	it("forwards dialogs with a task label, one at a time", async () => {
		const order: string[] = [];
		let release!: () => void;
		const parent = {
			confirm: vi.fn(async (title: string) => {
				order.push(`start ${title}`);
				await new Promise<void>((r) => (release = r));
				order.push(`end ${title}`);
				return true;
			}),
			select: vi.fn(async (title: string) => {
				order.push(`select ${title}`);
				return "b";
			}),
			notify: vi.fn(),
		} as unknown as ExtensionUIContext;
		const ui = createSubagentUi(task, () => parent, new DialogQueue());
		const a = ui.confirm("Allow?", "rm -rf build");
		const b = ui.select("Pick", ["a", "b"]);
		await vi.waitFor(() => expect(order).toEqual(["start [t2 Deploy] Allow?"]));
		release();
		expect(await a).toBe(true);
		expect(await b).toBe("b");
		expect(order).toEqual(["start [t2 Deploy] Allow?", "end [t2 Deploy] Allow?", "select [t2 Deploy] Pick"]);
		ui.notify("connected", "info");
		expect(parent.notify).toHaveBeenCalledWith("[t2 Deploy] connected", "info");
	});

	it("answers like print mode without a UI and ignores screen changes", async () => {
		const ui = createSubagentUi(task, () => undefined, new DialogQueue());
		expect(await ui.confirm("x", "y")).toBe(false);
		expect(await ui.input("x")).toBeUndefined();
		expect(() => ui.setWidget("k", ["x"])).not.toThrow();
		expect(ui.getEditorText()).toBe("");
	});
});

describe("compat", () => {
	it("finds the main session's model runtime", () => {
		const runtime = { getModel: () => undefined };
		expect(runtimeOf({ modelRegistry: { runtime } } as never)).toBe(runtime);
		expect(runtimeOf({ modelRegistry: {} } as never)).toBeUndefined();
	});

	it("collects extensions loaded only for this run", () => {
		const tools = [
			{ sourceInfo: { path: "/ext/a.ts", scope: "temporary" } },
			{ sourceInfo: { path: "/ext/b.ts", scope: "user" } },
			{ sourceInfo: { path: "<inline>", scope: "temporary" } },
			{ sourceInfo: { path: "builtin:read", scope: "temporary", source: "builtin" } },
			{ sourceInfo: { path: "builtin:mcp", scope: "temporary" } },
			{ sourceInfo: { path: "/ext/d.ts", scope: "temporary", source: "cli" } },
		];
		const argv = ["node", "pi", "-e", "./c.ts", "--extension", "npm:some-pkg", "-e", "/ext/a.ts"];
		expect(temporaryExtensionPaths(tools, [], argv, "/work")).toEqual([
			path.resolve("/ext/a.ts"),
			path.resolve("/ext/d.ts"),
			path.resolve("/work/c.ts"),
		]);
	});

	it("reads the CLI flags that turn capabilities off", () => {
		expect(cliCapabilityFlags(["pi", "--no-mcp", "-ns"])).toEqual({
			noExtensions: false,
			noMcp: true,
			noSkills: true,
			noContextFiles: false,
		});
	});

	it("knows when pi runs in print or json mode", () => {
		expect(cliPrintMode(["node", "pi", "-p", "hi"])).toBe(true);
		expect(cliPrintMode(["node", "pi", "--mode", "json", "hi"])).toBe(true);
		expect(cliPrintMode(["node", "pi", "--mode", "rpc"])).toBe(false);
		expect(cliPrintMode(["node", "pi"])).toBe(false);
	});
});
