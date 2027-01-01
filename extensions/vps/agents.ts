import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	ExternalJobProviderError,
	registerExternalJobProvider,
	validateExternalJobHandle,
	validateExternalJobResult,
} from "pi-subagents/external-job-provider";

const provider = "vps";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const field = (v: unknown, max: number): v is string =>
	typeof v === "string" && !!v && v.length <= max && v === v.trim() && !/[\x00-\x1f\x7f]/.test(v);

/** Only explicit, qualified models use Paseo. Ordinary Pi models never fall back to it. */
export function routeForModel(model: unknown) {
	if (!field(model, 520)) return;
	const match = /^(?:vps\/([\w][\w.-]{0,127})\/([\w][\w.-]{0,127})|antigravity)\/(\S+)$/.exec(model);
	if (!match || match[3].length > 256 || match[3].split("/").some(part => !part || part === "..")) return;
	return { target: match[1] ?? "local", provider: match[2] ?? "antigravity", model: match[3] };
}

function hubPrefix(scope: string) {
	const url = URL.canParse(scope) && new URL(scope);
	if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
		throw new Error("VPS Hub scope must be an HTTP(S) URL without credentials, query or fragment");
	}
	return `vps:${digest(url.href).slice(0, 32)}:`;
}

function text(value: unknown, max: number) {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error("Invalid VPS job text");
	const clean = value.replaceAll("\0", "�").trim();
	const marker = "\n[truncated by VPS bridge]";
	return clean.length > max ? clean.slice(0, max - marker.length) + marker : clean || undefined;
}

/** pi-subagents owns polling, recovery, artifacts and completion wakes. Its v1 protocol has no remote stop. */
export function registerVpsAgents(
	pi: ExtensionAPI,
	call: (name: string, input: Record<string, unknown>, signal?: AbortSignal) => Promise<any>,
	scope: string,
): void {
	const localHub = ["127.0.0.1", "[::1]", "localhost"].includes(URL.canParse(scope) ? new URL(scope).hostname : "");
	const prefix = hubPrefix(scope);
	const validId = (id: unknown): id is string => field(id, 256 - prefix.length);

	async function request(op: "agent_start" | "agent_status" | "agent_result", input: Record<string, unknown>) {
		const job: unknown = await call(op, input);
		if (!record(job) || !validId(job.id) || (op !== "agent_start" && job.id !== input.id)) {
			throw new ExternalJobProviderError("Invalid or mismatched VPS job id", { code: "invalid-job-id" });
		}
		const { state } = job;
		const failed = state === "failed" || state === "blocked" || state === "stopped";
		const handle = validateExternalJobHandle(provider, {
			providerJobId: prefix + job.id,
			state,
			...(failed ? { failureCode: `vps-${state}`, failureMessage: text(job.error, 4096) ?? `VPS job ${state}` } : {}),
		});
		if (op !== "agent_result") return handle;
		return validateExternalJobResult(provider, { ...handle, output: text(job.output, 1024 * 1024) });
	}

	async function lookup(providerJobId: string, op: "agent_status" | "agent_result") {
		const id = providerJobId.startsWith(prefix) && providerJobId.slice(prefix.length);
		if (!validId(id)) throw new ExternalJobProviderError("Invalid job id or different VPS Hub", { code: "wrong-hub" });
		return request(op, { id });
	}

	const dispose = registerExternalJobProvider({
		name: provider,
		// The pinned pi-subagents patch consults this hook on each single or parallel step.
		...{ acceptsModel: (model: string) => !!routeForModel(model) },
		async start({ agent, options, sessionId, runId, stepIndex, prompt, cwd }) {
			const route = record(options) && Object.keys(options).length === 1 ? routeForModel(options.model) : undefined;
			if (agent !== "general" || !route) {
				throw new ExternalJobProviderError("Expected general with a qualified VPS model", { code: "route-denied" });
			}
			if (!field(runId, 256) || (sessionId !== undefined && !field(sessionId, 4096)) ||
				!Number.isSafeInteger(stepIndex) || stepIndex < 0 || typeof prompt !== "string" || !prompt.trim() || prompt.includes("\0")) {
				throw new ExternalJobProviderError("Invalid VPS job input", { code: "invalid-start" });
			}
			// A retry belongs to this step, not to every run with identical prompt text.
			const key = digest(JSON.stringify([prefix, sessionId, runId, stepIndex]));
			// A client path is meaningful only for a loopback Hub's own local provider.
			const here = localHub && route.target === "local" && cwd?.startsWith("/");
			return request("agent_start", { ...route, key, prompt, ...(here ? { cwd } : {}) });
		},
		status: id => lookup(id, "agent_status"),
		reattach: id => lookup(id, "agent_status"),
		result: id => lookup(id, "agent_result"),
	});
	pi.on("session_shutdown", dispose);
}
