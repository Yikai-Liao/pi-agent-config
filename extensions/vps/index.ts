import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerVpsAgents } from "./agents.ts";
import { preflight } from "./preflight.ts";

const groups = {
	vps: "Fleet: exec({targets,argv}) → items. local = Hub. Delegate via subagent general, model antigravity/<id> or vps/<target>/<provider>/<id>.",
	ops: "Fleet: gpu({}), recipes({}), script({name,args}), check({suite,key}), collect({key}).",
};

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

type Entry = {
	name: string;
	namespace: keyof typeof groups;
	description: string;
	parameters: Record<string, unknown>;
	outputSchema: Record<string, unknown>;
};

/** A trusted Hub supplies both schemas. Never follow a redirect with credentials or retry a write. */
export function connectHub(base: string, token?: string) {
	const url = new URL(base);
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.username || url.password || url.search || url.hash ||
		(url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
		throw new Error("PI_VPS_URL must be a clean HTTPS or loopback HTTP base URL");
	}
	url.pathname = url.pathname.replace(/\/$/, "") + "/v1/operations";
	return async (name: string, input: unknown, signal?: AbortSignal) => {
		const timeout = AbortSignal.timeout(name === "catalog" ? 5000 : 120000);
		const response = await fetch(url, {
			method: "POST",
			body: JSON.stringify({ name, input }),
			redirect: "error",
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
		}).catch((cause: unknown) => {
			throw new Error(`VPS ${name} transport lost; check the original key or ID before retrying`, { cause });
		});
		const result = await response.json().catch(() => null) as Record<string, unknown> | null;
		if (!response.ok || !result || typeof result !== "object" || Array.isArray(result)) {
			throw new Error(`VPS ${name} HTTP ${response.status}: ${result?.error ?? "invalid reply; check the original submission"}`);
		}
		return result as Record<string, Json>;
	};
}

function catalogOf(reply: Record<string, unknown>): Entry[] {
	const names = new Set<string>();
	if (reply.version !== 1 || !Array.isArray(reply.tools) || !reply.tools.length || reply.tools.length > 128) {
		throw new Error("Invalid VPS catalog version or size");
	}
	for (const item of reply.tools) {
		if (!item || !Object.hasOwn(groups, item.namespace) || typeof item.name !== "string" ||
			!/^[a-z][a-z0-9_]{0,47}$/.test(item.name) || names.has(item.name) ||
			typeof item.description !== "string" || item.parameters?.type !== "object" ||
			item.outputSchema?.type !== "object") throw new Error("Invalid VPS tool definition");
		names.add(item.name);
	}
	return reply.tools;
}

/** Native tools, not another JS executor. Pi owns discovery, nested tool hooks and the transcript. */
export default function vps(pi: ExtensionAPI) {
	const url = process.env.PI_VPS_URL;
	if (!url) return;
	const call = connectHub(url, process.env.PI_VPS_TOKEN);
	registerVpsAgents(pi, call, url);
	let catalog: Entry[] = [];
	let ready: Promise<void> | undefined;
	// Short-lived commands can shut down before catalog discovery completes.
	const discovery = new AbortController();
	pi.on("session_shutdown", () => discovery.abort());
	pi.on("session_start", (_event, ctx) => {
		if (ready) return;
		ready = call("catalog", {}, discovery.signal).then(result => {
			if (discovery.signal.aborted) return;
			catalog = catalogOf(result);
			for (const tool of catalog) {
				const { name, namespace, description, parameters, outputSchema } = tool;
				pi.registerTool({
					name: `${namespace}__${name}`,
					label: `${namespace}.${name}`,
					description,
					namespace: { name: namespace, description: groups[namespace] },
					exposure: "deferred",
					parameters: parameters as ToolDefinition["parameters"],
					outputSchema: outputSchema as ToolDefinition["outputSchema"],
					async execute(_id, input, signal) {
						const result = await call(name, input, signal);
						const { image, ...data } = result;
						const content = [{ type: "text" as const, text: JSON.stringify(data) }];
						return { content, structuredContent: image ? result : data, details: data };
					},
				});
			}
		});
		for (const [name, description] of Object.entries(groups)) {
			pi.registerPendingNamespace({ name, description }, ready);
		}
		void ready.catch(error => {
			if (!discovery.signal.aborted) ctx.ui.notify(`VPS unavailable: ${error.message}; /reload to reconnect`, "warning");
		});
	});
	pi.on("tool_call", async event => {
		if (event.toolName !== "codemode" || typeof event.input.code !== "string") return;
		if (!/\btools\s*\.\s*(vps|ops)\b/.test(event.input.code)) return;
		try { await ready; } catch {
			return { block: true, reason: "VPS unavailable; no operations executed. /reload to reconnect." };
		}
		const errors = preflight(event.input.code, catalog);
		if (errors) return { block: true, reason: `No operations executed.\n${errors}` };
	});
}
