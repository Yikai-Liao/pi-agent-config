import assert from "node:assert/strict";
import test from "node:test";
import { preflight } from "../extensions/vps/preflight.ts";

const catalog = [
	{ namespace: "vps", name: "exec", parameters: {
		type: "object", additionalProperties: false, required: ["host", "cmd"],
		properties: {
			host: { type: "string" }, cmd: { type: "string" }, timeout: { type: "integer" },
			heavy: { type: "boolean" }, env: { type: "object" }, argv: { type: "array" },
		},
	} },
	{ namespace: "ops", name: "job_status", parameters: {
		type: "object", properties: { id: { type: "number" }, label: { type: ["string", "null"] } },
	} },
] as const;

test("reports multiple direct calls and fields with one-based source positions, not argument values", () => {
	const result = preflight(`// @options: {"timeout_ms":1000}
await tools.vps.exce({});
return await Promise.all([
  tools.ops.xxx({}),
  tools.vps.exec({cmd: 123, hot: "private"}),
]);`, catalog)!;
	assert.match(result, /2:17 tools\.vps\.exce: .*exec/);
	assert.match(result, /4:13 tools\.ops\.xxx: .*api\("ops"\)/);
	assert.match(result, /5:18 tools\.vps\.exec: .*required.*host/);
	assert.match(result, /5:24 tools\.vps\.exec: .*cmd.*string/);
	assert.match(result, /5:29 tools\.vps\.exec: .*unexpected.*hot/);
	assert.doesNotMatch(result, /123|private/);
});

test("checks only obvious top-level literal types and closed object keys", () => {
	const result = preflight(`tools.vps.exec({host:null, 'cmd':true, timeout:-1.5, heavy:0, env:[], argv:{}})`, catalog)!;
	for (const [key, type] of Object.entries({ host: "string", cmd: "string", timeout: "integer",
		heavy: "boolean", env: "object", argv: "array" })) assert.match(result, new RegExp(`${key}.*${type}`));
	assert.match(preflight("tools.vps.exec()", catalog)!, /required.*host.*cmd/);
	assert.equal(preflight(`
		for await (const host of hosts) await tools.vps.exec({host, cmd: getCmd(), timeout: -1, env: {}, argv: []});
		return tools.ops.job_status({id: 2, label: null, extra: true});`, catalog), undefined);
});

test("leaves dynamic calls, ambiguous objects, aliases, optional probes and Pi spellings to the sandbox", () => {
	for (const code of [
		"const args = {}; tools.vps.exec(args)", "tools.vps.exec({...args, extra: 1})",
		"tools.vps.exec({[key]: 1})", "tools.vps.exec({get cmd(){throw Error()}})",
		"const v = tools.vps; v.exce({})", "tools.vps[name]({})", "tools.ops.unknown?.()",
		"tools.VPS.Exec({})", "tools.vps.E_X_E_C({})", "tools.ops.JobStatus({id: 1})",
		"tools.vps.exec({host:'a',cmd:1,cmd:'ok'})", "tools.ops.job_status({id: +'2'})",
		"tools.vps.exec({host:'a',cmd:{toJSON(){return 'ok'}}, ignored:undefined})",
	]) assert.equal(preflight(code, catalog), undefined, code);
});

test("does not mistake local bindings for the sandbox tools", () => {
	for (const code of [
		"const tools = mock; tools.vps.exce()", "function f(tools) { tools.ops.xxx() }",
		"({api: tools}) => tools.vps.exec({})", "try {} catch (tools) { tools.vps.exce() }",
		"function f(){ tools.ops.xxx(); var tools }", "tools = mock; tools.vps.exce()",
	]) assert.equal(preflight(code, catalog), undefined, code);
});

test("never runs code and leaves local tools, absent catalogs and syntax errors alone", () => {
	assert.equal(preflight(`// tools.vps.exce()
		const s = "tools.ops.xxx()"; await tools.bash({}); return tools.read({})`, catalog), undefined);
	assert.equal(preflight("tools.ops.xxx()", catalog.slice(0, 1)), undefined);
	assert.equal(preflight("tools.vps.exce()", []), undefined);
	assert.equal(preflight("return tools.vps.exce(", catalog), undefined);
	const code = "globalThis.__vpsPreflightRan = true; throw Error(); tools.vps.exce()";
	assert.match(preflight(code, catalog)!, /exce/);
	assert.equal(Object.hasOwn(globalThis, "__vpsPreflightRan"), false);
});
