import assert from "node:assert/strict";
import test from "node:test";
import install from "../extensions/codemode-view.ts";

const source = '// @options: {"timeout_ms": 5000}\nconst records=await Promise.allSettled([tools.read({path:"/demo.txt"}),tools.read({path:"/notes.txt"})]);return records.map(r=>r.value)';

function harness() {
	let resolve!: Function, command!: Function;
	install({
		registerToolRenderer(callback: Function) { resolve = callback; },
		registerCommand(name: string, options: any) {
			assert.equal(name, "codemode-view");
			command = (args: string) => options.handler(args, { ui: { notify() {} } });
		},
	} as any);
	const calls: any[] = [];
	const native = {
		renderShell: "default",
		renderResult() {},
		renderCall(args: any, theme: any, context: any) {
			calls.push({ args, theme, context });
			// The native renderer clears and reuses a Container, not our wrapper.
			const child = context.lastComponent ?? { render() { return [this.code]; }, invalidate() {} };
			child.code = args.code;
			return child;
		},
	};
	const renderer = resolve("codemode", () => native);
	const theme = {}, state = {};
	let component: any, invalidations = 0;
	function update(code: unknown, overrides = {}) {
		const args = Object.freeze({ code, extra: "keep" });
		const context = Object.freeze({
			args, state, lastComponent: component, argsComplete: true, isPartial: false, isError: false,
			invalidate() { invalidations++; }, ...overrides,
		});
		component = renderer.renderCall(args, theme, context);
		return { component, context };
	}
	return { resolve, native, renderer, theme, calls, update, command, get invalidations() { return invalidations; } };
}

test("wraps only an existing codemode call renderer; leaves shell and result slots alone", () => {
	const { resolve, native, renderer } = harness();
	assert.equal(resolve("read", () => native), native);
	assert.equal(resolve("codemode", () => undefined), undefined);
	const resultOnly = { renderResult: native.renderResult };
	assert.equal(resolve("codemode", () => resultOnly), resultOnly);
	assert.equal(renderer.renderShell, native.renderShell);
	assert.equal(renderer.renderResult, native.renderResult);
	assert.notEqual(renderer.renderCall, native.renderCall);
});

test("formats only the display copy, at the actual child width, including restored calls", async (t) => {
	const h = harness();
	const { component, context } = h.update(source, { argsComplete: false });
	for (let i = 0; i < 10; i++) assert.deepEqual(component.render(60), [source]);
	await t.waitFor(() => assert.equal(h.invalidations, 1));
	component.invalidate();
	const refreshed = h.update(source, { expanded: true });
	const [narrow] = refreshed.component.render(60);
	assert.match(narrow, /^\/\/ @options: \{"timeout_ms": 5000\}\nconst records = await Promise.allSettled\(\[\n/);
	assert.match(narrow, /return records\.map\(\(r\) => r\.value\);$/);
	const last = h.calls.at(-1);
	assert.equal(last.theme, h.theme);
	assert.equal(last.context.expanded, true);
	assert.equal(last.context.state, context.state);
	assert.equal(last.context.args, refreshed.context.args);
	assert.equal(last.context.args.code, source);
	assert.deepEqual(last.args, { code: narrow, extra: "keep" });
	assert.notEqual(last.context.lastComponent, component);
	for (let i = 0; i < 10; i++) refreshed.component.render(60);
	assert.equal(h.calls.length, 2);
	refreshed.component.render(70);
	refreshed.component.render(130);
	await t.waitFor(() => assert.equal(h.invalidations, 2));
	const [wide] = refreshed.component.render(130);
	assert.match(wide, /Promise\.allSettled\(\[tools\.read/);
	assert.notEqual(narrow, wide);
});

test("raw mode toggles existing rows and reuses the cached pretty view", async (t) => {
	const h = harness();
	const { component } = h.update(source);
	component.render(60);
	await t.waitFor(() => assert.equal(h.invalidations, 1));
	const pretty = component.render(60);
	assert.notDeepEqual(pretty, [source]);
	await h.command("raw");
	assert.deepEqual(component.render(60), [source]);
	await h.command("bad");
	assert.deepEqual(component.render(60), [source]);
	await h.command("pretty");
	assert.deepEqual(component.render(60), pretty);
	await h.command("");
	assert.deepEqual(component.render(60), [source]);
	assert.equal(h.invalidations, 1);
});

test("partial, invalid, oversized and failed calls retain raw arguments and line numbers", async (t) => {
	for (const [code, flags] of [
		[source, { isPartial: true, argsComplete: false }], [source, { isPartial: true, executionStarted: true }],
		[source, { isError: true }], [null, {}], ["", {}], [" ".repeat(20_000) + source, {}],
	] as const) {
		const h = harness();
		const { component, context } = h.update(code, flags);
		assert.equal(h.calls[0].args, context.args);
		assert.equal(h.calls[0].context, context);
		assert.deepEqual(component.render(50), [code]);
	}
	const h = harness();
	const invalid = "return (";
	const bad = h.update(invalid).component;
	bad.render(60);
	const stale = harness();
	stale.update(source).component.render(60);
	const error = stale.update(source, { isError: true });
	const next = harness();
	next.update(source).component.render(60);
	await t.waitFor(() => assert.equal(next.invalidations, 1));
	assert.deepEqual(bad.render(60), [invalid]);
	assert.deepEqual(error.component.render(60), [source]);
	assert.equal(h.invalidations, 0);
	assert.equal(stale.invalidations, 0);
});
