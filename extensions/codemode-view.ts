import { setImmediate as yieldToUI } from "node:timers/promises";
import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
type Call = NonNullable<ToolRenderers["renderCall"]>;
type Component = ReturnType<Call>;
type Layout = { width: number; code: string };

// Standalone never searches cwd for a config, plugins or an editorconfig.
async function formatScript(source: string, printWidth: number) {
	const [prettier, babel, estree] = await Promise.all([
		import("prettier/standalone"), import("prettier/plugins/babel"), import("prettier/plugins/estree"),
	]);
	return (await prettier.format(source, {
		parser: "babel", plugins: [babel, estree], printWidth, embeddedLanguageFormatting: "off",
	})).trimEnd();
}

// A resume can draw hundreds of rows together. Yield between parses and skip superseded widths.
let queue = Promise.resolve();

class ScriptView implements Component {
	child!: Component;
	source!: string;
	layout?: Layout;
	displayed?: string;
	raw!: () => boolean;
	draw!: (code: string) => Component;
	requestRender!: () => void;

	private get code() {
		return this.raw() ? this.source : this.layout?.code ?? this.source;
	}

	refresh() {
		this.displayed = this.code;
		this.child = this.draw(this.displayed);
	}

	render(width: number) {
		// Pi already subtracted the tool shell's horizontal padding.
		if (!this.raw() && this.layout?.width !== width) {
			const layout = this.layout = { width, code: this.source };
			queue = queue.then(async () => {
				if (this.layout !== layout) return;
				await yieldToUI();
				if (this.layout !== layout) return;
				const code = await formatScript(this.source, width);
				if (this.layout !== layout || !code || code === this.source) return;
				layout.code = code;
				if (!this.raw()) this.requestRender();
			}).catch(() => { /* Keep the original, including on subsequent frames at this width. */ });
		}
		if (this.displayed !== this.code) this.refresh();
		return this.child.render(width);
	}

	invalidate() {
		this.child.invalidate();
	}
}

function wrap(native: Call, raw: () => boolean): Call {
	return (args, theme, context) => {
		const previous = context.lastComponent instanceof ScriptView ? context.lastComponent : undefined;
		const ctx = previous ? { ...context, lastComponent: previous.child } : context;
		const source = args && typeof args === "object" && "code" in args ? args.code : undefined;
		// Restored rows have argsComplete=false even with a final result. Never reflow a
		// streaming script or an error: stack traces refer to the original line numbers.
		if (context.isPartial !== false || context.isError || typeof source !== "string" || !source || source.length > 16_384) {
			if (previous) previous.layout = undefined;
			return native(args, theme, ctx);
		}

		const view = previous ?? new ScriptView();
		if (view.source !== source) view.layout = undefined;
		view.source = source;
		view.raw = raw;
		view.requestRender = context.invalidate;
		view.draw = (code) => native(code === source ? args : { ...(args as object), code }, theme, ctx);
		view.refresh();
		return view;
	};
}

export default function codemodeView(pi: ExtensionAPI) {
	let raw = false;
	pi.registerToolRenderer((name, next) => {
		const renderer = next();
		if (name !== "codemode" || !renderer?.renderCall) return renderer;
		return { ...renderer, renderCall: wrap(renderer.renderCall, () => raw) };
	});
	pi.registerCommand("codemode-view", {
		description: "Toggle codemode script display, or choose raw / pretty",
		async handler(args, ctx) {
			const mode = args.trim();
			if (mode && mode !== "raw" && mode !== "pretty") {
				ctx.ui.notify("Usage: /codemode-view [raw|pretty]", "warning");
				return;
			}
			raw = mode ? mode === "raw" : !raw;
			ctx.ui.notify(`Codemode view: ${raw ? "raw" : "pretty"}`, "info");
		},
	});
}
