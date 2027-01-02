import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

const NOTE = "[Pi: mid-task steer. Apply this correction or answer the question, then continue any unfinished authorized work. Explicit pause, cancellation, answer-only, or changed scope takes precedence.]";
const DELIVERY = "steer-continuity:delivered";

// Millisecond timestamps alone collide for messages delivered in a batch.
function deliveryKey(timestamp: number, text: string) {
	return `${timestamp}:${createHash("sha256").update(text).digest("base64url")}`;
}

/** Reconstruct only deliveries on this branch, including those retained across compaction. */
export function deliveredSteers(branch: readonly SessionEntry[]) {
	const keys = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== DELIVERY) continue;
		const key = (entry.data as { key?: unknown } | undefined)?.key;
		if (typeof key === "string") keys.add(key);
	}
	return keys;
}

/** Preserve object identity for unchanged messages: Pi uses it to retain mid-turn system updates. */
export function projectSteers<T extends AgentMessage>(messages: T[], delivered: ReadonlySet<string>): T[] {
	if (!delivered.size) return messages;
	return messages.map(message => {
		if (message.role !== "user") return message;
		const content = typeof message.content === "string" ?
			[{ type: "text" as const, text: message.content }] : message.content;
		const text = content.map(block => block.type === "text" ? block.text : "").join("");
		if (!delivered.has(deliveryKey(message.timestamp, text))) return message;
		return { ...message, content: [{ type: "text" as const, text: NOTE }, ...content] };
	});
}

// A steer and a follow-up become indistinguishable user messages once queued. Bind
// the delivery mode to the message actually received, not to the next model turn.
// Only annotate the projection: no rewriting user history or automatic retries.
export default function steerContinuity(pi: ExtensionAPI) {
	const queued: { text: string; source: string }[] = [];
	let delivered = new Set<string>();
	let current: { timestamp: number; firstReply?: string } | undefined;

	function resetRun() {
		queued.length = 0;
		current = undefined;
	}

	function restore(_event: unknown, ctx: ExtensionContext) {
		resetRun();
		delivered = deliveredSteers(ctx.sessionManager.getBranch());
	}
	pi.on("session_start", restore);
	pi.on("session_tree", restore);
	pi.on("agent_settled", resetRun);

	pi.on("input", (event) => {
		if (event.source === "extension" || event.streamingBehavior !== "steer") return;
		// Commands may expand into a different message. Never guess a match.
		if (!event.text.trim() || event.text.trimStart().startsWith("/")) return;
		queued.push({ text: event.text, source: event.source });
	});
	pi.on("message_start", ({ message }) => {
		if (message.role !== "user") return;
		current = undefined;
		const text = typeof message.content === "string" ? message.content :
			message.content.map(block => block.type === "text" ? block.text : "").join("");
		const index = queued.findIndex(item => item.text === text);
		if (index < 0) return;
		const [item] = queued.splice(index, 1);
		const timestamp = message.timestamp;
		const key = deliveryKey(timestamp, text);
		delivered.add(key);
		current = { timestamp };
		pi.appendEntry(DELIVERY, { key, source: item.source });
	});

	pi.on("context", ({ messages }) => {
		if (!delivered.size) return;
		return { messages: projectSteers(messages, delivered) };
	});

	pi.on("message_end", ({ message }) => {
		if (!current || message.role !== "assistant" || message.stopReason === "error") return;
		current.firstReply ??= message.stopReason;
	});
	pi.on("agent_before_settle", (event, ctx) => {
		if (!current || ctx.signal?.aborted || ctx.hasPendingMessages() || event.continue) return;
		// A text-only reply can also be an intentional stop. Record the signal for
		// evaluation, never turn it into authority to start another request.
		const data = { ...current, outcome: event.outcome };
		current = undefined;
		return { entries: [...event.entries, { type: "custom", customType: "steer-continuity:settled", data }] };
	});
}
