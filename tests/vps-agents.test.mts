import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getExternalJobProvider } from "pi-subagents/external-job-provider";
import { registerVpsAgents, routeForModel } from "../extensions/vps/agents.ts";
// Exercise the pinned 0.91.0 runner/bridge itself. Only the public provider API is used in production.
import { runExternalJob } from "../node_modules/pi-subagents/src/runs/shared/external-job-runner.js";
import { serviceExternalJobBridgeRequests } from "../node_modules/pi-subagents/src/runs/shared/external-job-bridge.js";
import { externalJobForModel, resolveEffectiveSubagentModel } from "../node_modules/pi-subagents/src/runs/shared/model-resolution.js";
import { validateWorkflowScript } from "../node_modules/pi-subagents/src/workflows/scripted-workflow.js";

const scope = "https://hub.example/api";
const route = { target: "remote", provider: "codex", model: "test-model" };
const start = {
	agent: "general", cwd: "/private/host", prompt: "approved text", promptDigest: "digest", options: { model: "vps/remote/codex/test-model" },
	sessionId: "/private/parent.jsonl", runId: "run-1", stepIndex: 0,
};



function register(t: TestContext, call: Parameters<typeof registerVpsAgents>[1], url = scope) {
	let shutdown: () => void;
	registerVpsAgents({ on(name: string, hook: () => void) {
		assert.equal(name, "session_shutdown");
		shutdown = hook;
		t.after(hook);
	} } as any, call, url);
	return { provider: getExternalJobProvider("vps")!, shutdown: () => shutdown() };
}

test("real registry: idempotent per-step key, hub ownership and lifecycle", async t => {
	const calls: Record<string, unknown>[] = [];
	const call = async (op: string, args: Record<string, unknown>) => {
		assert.equal(op, "agent_start");
		calls.push(args);
		return { id: "first", state: "queued", output: "not a result", artifactPath: "/untrusted" };
	};
	const { provider, shutdown } = register(t, call);
	assert.equal(provider.followUp, undefined);
	assert.equal("cancel" in provider, false);
	const first = await provider.start(start);
	assert.deepEqual(first, { state: "queued", providerJobId: first.providerJobId });
	assert.match(first.providerJobId, /^vps:[a-f\d]{32}:first$/);
	const key = calls[0].key;
	assert.match(String(key), /^[a-f\d]{64}$/);
	assert.deepEqual(calls[0], { ...route, prompt: start.prompt, key });
	await provider.start(start);
	assert.equal(calls.pop()!.key, key);
	for (const change of [{ stepIndex: 1 }, { runId: "run-2" }, { sessionId: "other" }]) {
		await provider.start({ ...start, ...change });
	}
	const next = register(t, call, "https://other.example/api");
	shutdown(); // stale disposer must not remove replacement
	assert.equal(getExternalJobProvider("vps"), next.provider);
	await next.provider.start(start);
	assert.equal(new Set(calls.map(input => input.key)).size, 5);
	for (const method of ["status", "result", "reattach"] as const) {
		await assert.rejects(async () => next.provider[method](first.providerJobId), /different VPS Hub/);
	}
	assert.equal(calls.length, 5);
	next.shutdown();
	assert.equal(getExternalJobProvider("vps"), undefined);
});

test("fail closed on malformed or unqualified routes, credentials and invalid starts", async t => {
	const call = async () => assert.fail("must not dispatch");
	for (const model of ["openai/gpt-6.3-astra", "gemini-4-neon", "antigravity/", "vps/../pi/x", "vps/host/cli//bad"]) {
		assert.equal(routeForModel(model), undefined);
	}
	for (const url of ["https://user:secret@hub/", "https://hub/?token=secret", "https://hub/#secret", "not a url"]) {
		assert.throws(() => register(t, call, url), /without credentials/);
	}
	const { provider } = register(t, call);
	for (const change of [{ agent: "toString" }, { agent: "unknown" }, { options: route }, { options: { profile: "review" } },
		{ stepIndex: -1 }, { prompt: " " }, { runId: "x".repeat(257) }]) {
		await assert.rejects(async () => provider.start({ ...start, ...change }), /Expected general|Invalid VPS job input/);
	}
	await assert.rejects(async () => provider.result("raw-id"), /different VPS Hub/);
});

test("validate response identity, terminal errors and native text bounds; no remote artifact paths", async t => {
	let response: Record<string, unknown> = { id: "hub-id", state: "running" };
	const { provider } = register(t, async () => response);
	const { providerJobId } = await provider.start(start);
	for (const id of ["", " id", "x".repeat(256), null]) {
		response = { id, state: "running" };
		await assert.rejects(async () => provider.start(start), /job id/);
	}
	response = { id: "wrong", state: "completed" };
	await assert.rejects(async () => provider.result(providerJobId), /mismatched/);
	response = { id: "hub-id", state: "unknown" };
	await assert.rejects(async () => provider.status(providerJobId), /state/);
	for (const state of ["blocked", "failed", "stopped"]) {
		response = { id: "hub-id", state, error: " denied\0 ", artifactPath: "/untrusted", agentId: "private" };
		assert.deepEqual(await provider.result(providerJobId), {
			providerJobId, state, failureCode: `vps-${state}`, failureMessage: "denied�",
		});
	}
	response = { id: "hub-id", state: "failed", error: "a".repeat(5000), output: "b".repeat(1024 ** 2 + 1) };
	const result = await provider.result(providerJobId);
	assert.equal(result.failureMessage?.length, 4096);
	assert.equal(result.output?.length, 1024 ** 2);
	assert.match(result.output!, /truncated/);
});

test("native async bridge polls and recovers via reattach, without a second dispatch", { timeout: 10_000 }, async t => {
	const asyncDir = mkdtempSync(join(tmpdir(), "vps-bridge-"));
	const ops: string[] = [];
	const call = async (op: string, input: Record<string, unknown>) => {
		ops.push(op);
		if (op === "agent_start") return { id: "hub-id", state: "queued" };
		assert.deepEqual(input, { id: "hub-id" });
		return { id: "hub-id", state: "completed", output: "  final text\n", artifactPath: "/remote/file" };
	};
	const { shutdown } = register(t, call);
	const poll = setInterval(() => serviceExternalJobBridgeRequests(asyncDir), 10);
	t.after(() => { clearInterval(poll); rmSync(asyncDir, { force: true, recursive: true }); });
	const options = { ...start, asyncDir, provider: "vps" };
	const first = await runExternalJob(options);
	assert.equal(first.exitCode, 0, first.error);
	assert.equal(first.output, "final text");
	assert.deepEqual(ops, ["agent_start", "agent_status", "agent_result"]);
	assert.equal(readFileSync(join(asyncDir, "external-job-0.result.md"), "utf8"), "final text");
	const { providerJobId, promptDigest } = first.externalJob!;
	const externalJob = { provider: "vps", providerJobId, promptDigest, state: "running" };
	writeFileSync(join(asyncDir, "status.json"), JSON.stringify({ steps: [{ externalJob }] }));
	shutdown();
	register(t, call);
	const recovered = await runExternalJob(options);
	assert.equal(recovered.output, first.output);
	assert.deepEqual(ops.slice(3), ["agent_status", "agent_result"]);
});

test("one general profile: model selects transport independently in each workflow lane", async t => {
	const calls: Record<string, unknown>[] = [];
	const { provider } = register(t, async (_op, input) => {
		calls.push(input);
		return { id: "job-" + calls.length, state: "queued" };
	}, "http://127.0.0.1:8790");
	const file = join(import.meta.dirname, "../examples/vps/parallel.js");
	const names: string[] = [];
	const checked = validateWorkflowScript(readFileSync(file, "utf8"), {
		agentNameError(name) { names.push(name); return undefined; },
	});
	assert.deepEqual(checked, { ok: true, errors: [] });
	assert.deepEqual(names, ["general", "general"]);
	const model = "antigravity/gemini-4-neon";
	const registry = [{ provider: "openai", id: "native" }];
	assert.equal(resolveEffectiveSubagentModel(model, undefined, undefined, registry), model);
	assert.equal(externalJobForModel("openai/native"), undefined);
	assert.equal(externalJobForModel(undefined), undefined);
	const runner = externalJobForModel(model);
	assert.deepEqual(runner, { type: "external-job", provider: "vps", options: { model } });
	await provider.start({ ...start, options: runner.options });
	await provider.start({ ...start, stepIndex: 1 });
	assert.deepEqual(calls.map(a => [a.target, a.provider, a.model, a.cwd]), [
		["local", "antigravity", "gemini-4-neon", start.cwd],
		["remote", "codex", "test-model", undefined],
	]);
	assert.notEqual(calls[0].key, calls[1].key);
	assert.throws(() => resolveEffectiveSubagentModel("bad/missing", undefined, undefined, registry), /Unknown/);
});
