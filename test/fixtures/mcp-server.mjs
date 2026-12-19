// Minimal MCP server over stdio (newline-delimited JSON-RPC) for tests. One tool: echo.
import readline from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const rl = readline.createInterface({ input: process.stdin });

rl.on("line", (line) => {
	let req;
	try {
		req = JSON.parse(line);
	} catch {
		return;
	}
	if (req.id === undefined) return; // notification
	switch (req.method) {
		case "initialize":
			return send({
				id: req.id,
				result: {
					protocolVersion: req.params?.protocolVersion ?? "2025-06-18",
					capabilities: { tools: {} },
					serverInfo: { name: "probe", version: "1.0.0" },
				},
			});
		case "ping":
			return send({ id: req.id, result: {} });
		case "tools/list":
			return send({
				id: req.id,
				result: {
					tools: [
						{
							name: "echo",
							description: "Echo text back",
							inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
						},
					],
				},
			});
		case "tools/call":
			return send({
				id: req.id,
				result: { content: [{ type: "text", text: `mcp echo: ${req.params?.arguments?.text ?? ""}` }] },
			});
		default:
			return send({ id: req.id, error: { code: -32601, message: `Unknown method ${req.method}` } });
	}
});
