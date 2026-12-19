/**
 * pi-offload web demo: one process serves the API and, through Vite, the browser app.
 *
 *   npm run demo:web        real models (see server/host.ts)
 *   npm run demo:web:mock   scripted models, no API key
 *
 * The main agent can run shell commands, so the server listens on 127.0.0.1 only, accepts only
 * its own host name (against DNS rebinding) and only JSON POSTs from its own origin.
 */
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createVite } from "vite";
import { ScratchpadError, TaskError } from "../../../src/index.ts";
import { createHost, type Host, HttpError } from "./host.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "..");
const repoRoot = path.resolve(webRoot, "..", "..");
const port = Number(process.env.PORT ?? 5173);
const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
const MAX_BODY = 64 * 1024;

let host: Host;
try {
	host = await createHost(repoRoot);
} catch (err) {
	console.error((err as Error).message);
	process.exit(1);
}

const server = http.createServer();
const vite = await createVite({
	root: webRoot,
	configFile: path.join(webRoot, "vite.config.ts"),
	appType: "spa",
	server: { middlewareMode: true, hmr: { server } },
});

server.on("request", (req, res) => {
	if (!allowedHosts.has(req.headers.host ?? "")) {
		res.writeHead(403).end("Forbidden host");
		return;
	}
	if (req.url?.startsWith("/api/")) {
		api(req, res).catch((err: unknown) => fail(res, err));
		return;
	}
	vite.middlewares(req, res);
});

async function api(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
	const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
	const route = `${req.method} ${url.pathname}`;

	if (route === "GET /api/events") return events(req, res);
	if (req.method === "POST") checkPost(req);

	if (route === "POST /api/prompt") {
		const { text } = await body(req);
		host.prompt(requireText(text));
		return json(res, 202, { ok: true });
	}
	if (route === "POST /api/scratchpad") {
		const { text, topic } = await body(req);
		const t = typeof topic === "string" && topic.trim() ? topic.trim() : undefined;
		return json(res, 200, host.writeNote(requireText(text), t));
	}
	if (route === "POST /api/abort") {
		await host.abort();
		return json(res, 200, { ok: true });
	}
	const match = /^\/api\/tasks\/([\w-]+)\/(transcript|steer|cancel)$/.exec(url.pathname);
	if (match) {
		const [, id = "", action] = match;
		if (req.method === "GET" && action === "transcript") return json(res, 200, host.transcript(id));
		if (req.method === "POST" && action === "steer") {
			const { text } = await body(req);
			return json(res, 200, await host.steer(id, requireText(text)));
		}
		if (req.method === "POST" && action === "cancel") return json(res, 200, await host.cancel(id));
	}
	throw new HttpError(404, `No route for ${route}`);
}

/** Server-sent events: the full state first, then every change. */
function events(req: http.IncomingMessage, res: http.ServerResponse): void {
	res.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache",
		Connection: "keep-alive",
	});
	const write = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
	write("snapshot", host.snapshot());
	const unsubscribe = host.subscribe((event) => write(event.type, event.data));
	const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
	req.on("close", () => {
		clearInterval(ping);
		unsubscribe();
	});
}

function checkPost(req: http.IncomingMessage): void {
	const origin = req.headers.origin;
	if (origin && !allowedHosts.has(origin.replace(/^https?:\/\//, ""))) throw new HttpError(403, "Forbidden origin");
	if (!req.headers["content-type"]?.startsWith("application/json"))
		throw new HttpError(415, "Expected application/json");
}

async function body(req: http.IncomingMessage): Promise<Record<string, unknown>> {
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY) throw new HttpError(413, "Body too large");
		chunks.push(chunk as Buffer);
	}
	try {
		const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		if (value && typeof value === "object") return value as Record<string, unknown>;
	} catch {}
	throw new HttpError(400, "Invalid JSON");
}

function requireText(value: unknown): string {
	if (typeof value !== "string" || !value.trim()) throw new HttpError(400, "text is required");
	return value.trim();
}

function json(res: http.ServerResponse, status: number, data: unknown): void {
	res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
}

function fail(res: http.ServerResponse, err: unknown): void {
	const status =
		err instanceof HttpError ? err.status : err instanceof TaskError ? 409 : err instanceof ScratchpadError ? 400 : 500;
	if (status === 500) console.error(err);
	if (res.headersSent) res.end();
	else json(res, status, { error: (err as Error).message });
}

server.listen(port, "127.0.0.1", () => {
	const { info } = host;
	console.log(`pi-offload web demo${info.mock ? " (mock models)" : ""}: http://localhost:${port}`);
	console.log(`  main ${info.model} · subagents ${info.subagentModel} · cwd ${info.cwd}`);
});

let stopping = false;
async function stop(): Promise<void> {
	if (stopping) return;
	stopping = true;
	await host.shutdown().catch((err: unknown) => console.error(err));
	await vite.close();
	server.closeAllConnections();
	server.close();
	process.exit(0);
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
