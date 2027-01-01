import { parse, type AnyNode, type CallExpression, type Expression, type Node, type ObjectExpression, type Property } from "acorn";

type Tool = { namespace: string; name: string; parameters: Record<string, unknown> };
const comparable = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

function staticFields(obj?: ObjectExpression) {
	const fields = new Map<string, Property>();
	for (const p of obj?.properties ?? []) {
		if (p.type !== "Property" || p.computed || p.method || p.kind !== "init") return;
		const key = p.key.type === "Identifier" ? p.key.name : p.key.type === "Literal" ? p.key.value : undefined;
		if (typeof key !== "string" || key === "__proto__" || key === "toJSON") return;
		fields.set(key, p);
	}
	return fields;
}

function literalType(value: Expression) {
	if (value.type === "ArrayExpression") return "array";
	if (value.type === "ObjectExpression") return staticFields(value) && "object";
	if (value.type === "TemplateLiteral" && !value.expressions.length) return "string";
	if (value.type === "UnaryExpression" && (value.operator === "-" || value.operator === "+")) {
		if (value.argument.type !== "Literal" || typeof value.argument.value !== "number") return;
		value = value.argument;
	}
	if (value.type !== "Literal" || value.regex || value.bigint) return;
	if (value.value === null) return "null";
	if (Number.isInteger(value.value)) return "integer";
	return typeof value.value;
}

function check(call: CallExpression, catalog: readonly Tool[], errors: string[]) {
	const method = call.callee;
	if (call.optional || method.type !== "MemberExpression" || method.optional || method.computed ||
		method.property.type !== "Identifier") return;
	const group = method.object;
	if (group.type !== "MemberExpression" || group.optional || group.computed || group.property.type !== "Identifier" ||
		group.object.type !== "Identifier" || group.object.name !== "tools") return;
	const ns = group.property.name, name = method.property.name;
	if (ns !== "vps" && ns !== "ops") return;
	const tools = catalog.filter(t => t.namespace === ns);
	if (!tools.length) return;
	function report(node: Node, message: string) {
		const { line, column } = node.loc!.start;
		errors.push(`${line}:${column + 1} tools.${ns}.${name}: ${message}`);
	}
	const tool = tools.find(t => t.name === name);
	if (!tool) {
		// Pi resolves case and punctuation variants itself, including sanitized identifiers.
		const wanted = comparable(name);
		if (name in Object.prototype || tools.some(t => comparable(t.name) === wanted)) return;
		const similar = tools.filter(t => t.name.startsWith(name.slice(0, 2))).slice(0, 3);
		const hint = similar.length ? ` Did you mean ${similar.map(t => t.name).join(" or ")}?` : "";
		return report(method.property, `Unknown tool.${hint} See await api("${ns}").`);
	}

	const arg = call.arguments[0];
	if (arg && arg.type !== "ObjectExpression") return;
	const fields = staticFields(arg);
	if (!fields) return;
	const { required, properties, additionalProperties, patternProperties } = tool.parameters;
	if (Array.isArray(required)) {
		const missing = required.filter(k => !fields.has(k));
		if (missing.length) report(arg ?? call, `Missing required: ${missing.join(", ")}.`);
	}
	const props = (properties ?? {}) as Record<string, { type?: unknown; nullable?: boolean }>;
	for (const [key, p] of fields) {
		const actual = literalType(p.value);
		if (!actual) continue; // A dynamic value can even disappear during JSON serialization.
		if (!Object.hasOwn(props, key)) {
			if (additionalProperties === false && !patternProperties) {
				report(p.key, `Remove unexpected field ${JSON.stringify(key)}.`);
			}
			continue;
		}
		const expected = props[key]?.type;
		if (typeof expected !== "string" || expected === actual ||
			(expected === "number" && actual === "integer") || (actual === "null" && props[key].nullable)) continue;
		report(p.value, `${JSON.stringify(key)} expects ${expected}, got ${actual}.`);
	}
}

export function preflight(code: string, catalog: readonly Tool[]): string | undefined {
	if (!catalog.length || !code.includes("tools")) return;
	const errors: string[] = [];
	let ambiguous = false;
	function visit(node: AnyNode, parent?: AnyNode) {
		// A binding, assignment or other bare use of tools may change resolution.
		// Give up on the script rather than implement scope/flow analysis.
		if (ambiguous) return;
		if (node.type === "WithStatement" || (node.type === "Identifier" && node.name === "tools" &&
			parent?.type !== "MemberExpression")) {
			ambiguous = true;
			return;
		}
		if (node.type === "CallExpression") check(node, catalog, errors);
		for (const child of Object.values(node)) {
			if (Array.isArray(child)) {
				for (const item of child) if (item?.type) visit(item, node);
			} else if (child?.type) visit(child, node);
		}
	}
	try {
		visit(parse(code, {
			ecmaVersion: "latest", locations: true, allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true,
		}));
	} catch {
		// QuickJS is authoritative about syntax; tool_call exceptions would block execution.
		return;
	}
	if (!ambiguous && errors.length) return errors.join("\n");
}
