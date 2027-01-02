import assert from "node:assert/strict";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import vps, { connectHub } from "../extensions/vps/index.ts";

function env(t: TestContext, url?: string) {
	for (const [key, value] of Object.entries({ PI_VPS_URL: url, PI_VPS_TOKEN: "test" })) {
		const old = process.env[key];
		if (value === undefined) delete process.env[key]; else process.env[key] = value;
		t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
	}
}

test("no Hub means no hooks, tools or routes; credentials require HTTPS or loopback", t => {
	env(t);
	vps({} as any);
	for (const url of ["http://example.org", "https://token@example.org", "https://example.org/?secret", "file:///root"]) {
		assert.throws(() => connectHub(url), /HTTPS/);
	}
});

test("no automatic replay of lost or redirected commands", async t => {
	let count = 0;
	const server = createServer((request, response) => {
		count++;
		assert.equal(request.url, "/base/v1/operations");
		assert.equal(request.headers.authorization, "Bearer test");
		if (count === 1) response.writeHead(307, { location: "/base/v1/operations" }).end();
		else request.socket.destroy();
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => { server.close(); });
	const address = server.address();
	assert(address && typeof address === "object");
	const call = connectHub(`http://127.0.0.1:${address.port}/base/`, "test");
	for (let i = 1; i <= 2; i++) {
		await assert.rejects(call("spawn", { key: "k" }), /original key/);
		assert.equal(count, i);
	}
});

test("late catalog replies cannot register tools or notify a disposed session", async t => {
	env(t, "https://hub.invalid");
	const pending = Promise.withResolvers<Response>();
	let signal: AbortSignal | null | undefined;
	t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) => {
		signal = options.signal;
		return pending.promise; // Deliver a reply even after cancellation.
	});
	const shutdown: Function[] = [];
	let start!: Function, ready!: Promise<void>;
	let touched = false;
	vps({
		on(name: string, hook: Function) {
			if (name === "session_start") start = hook;
			if (name === "session_shutdown") shutdown.push(hook);
		},
		registerPendingNamespace(_: unknown, promise: Promise<void>) { ready = promise; },
		registerTool() { touched = true; },
	} as any);
	start({}, { get ui() { touched = true; throw new Error("stale"); } });
	for (const stop of shutdown) stop();
	assert.equal(signal?.aborted, true);
	pending.resolve(Response.json({ version: 1, tools: [{ namespace: "vps", name: "hosts", description: "List",
		parameters: { type: "object" }, outputSchema: { type: "object" } }] }));
	await ready;
	assert.equal(touched, false);
});

test("first Code Mode call waits for discovery; only the raw structured result reaches JS", async t => {
	env(t, "https://hub.invalid");
	const hooks: Record<string, Function> = {};
	const tools: any[] = [], namespaces: string[] = [];
	const pi = {
		on(name: string, hook: Function) { hooks[name] = hook; },
		registerPendingNamespace({ name }: { name: string }) { namespaces.push(name); },
		registerTool(tool: any) { tools.push(tool); },
	};
	t.after(() => { hooks.session_shutdown(); });
	const ready = Promise.withResolvers<Response>();
	const calls: unknown[] = [];
	t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) => {
		const message = JSON.parse(String(options.body));
		calls.push(message);
		if (message.name === "catalog") return ready.promise;
		return Response.json({ items: [{ id: 42 }] });
	});
	vps(pi as any);
	hooks.session_start({}, {});
	assert.deepEqual(namespaces, ["vps", "ops"]);
	const before = (code: string) => hooks.tool_call({ toolName: "codemode", input: { code } });
	const blocked = before("await tools.write({}); return tools.vps.hots({})");
	assert.equal(await before("return tools.read({})"), undefined);
	ready.resolve(Response.json({ version: 1, tools: [{ namespace: "vps", name: "hosts", description: "List",
		parameters: { type: "object" }, outputSchema: { type: "object" } }] }));
	assert.equal((await blocked).block, true);
	assert.equal(calls.length, 1);
	assert.equal(tools[0].name, "vps__hosts");
	assert.equal(tools[0].exposure, "deferred");
	const result = await tools[0].execute("call-1", {});
	assert.deepEqual(result.structuredContent, { items: [{ id: 42 }] });
	assert.deepEqual(calls.at(-1), { name: "hosts", input: {} });
});
