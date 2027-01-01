import assert from "node:assert/strict";
import test from "node:test";
import install from "../extensions/steer-continuity.ts";

function harness() {
	const hooks = new Map<string, Function>();
	const entries: any[] = [];
	install({
		on: (name: string, callback: Function) => hooks.set(name, callback),
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
	} as any);
	const dispatch = (name: string, event: any = {}, ctx: any = {}) => hooks.get(name)!(event, {
		sessionManager: { getBranch: () => entries }, hasPendingMessages: () => false, ...ctx,
	});
	const project = (messages: any[]) => dispatch("context", { messages })?.messages ?? messages;
	dispatch("session_start");
	return { dispatch, entries, project };
}

const user = (content: string, timestamp = 101) => ({ role: "user", timestamp, content });

test("only actual steer deliveries receive a stable note; history and branch switches stay clean", () => {
	const { dispatch, entries, project } = harness();
	const a = user("correct this"), b = user("also check B"), unrelated = user("different text");
	const messages = [a, unrelated, b];
	for (const message of [a, b]) dispatch("input", { source: "rpc", streamingBehavior: "steer", text: message.content });
	assert.deepEqual(project(messages), messages);
	for (const message of messages) dispatch("message_start", { message });
	const annotated = project(messages);
	assert.match(annotated[0].content[0].text, /mid-task steer/);
	assert.equal(annotated[1], unrelated);
	assert.equal(annotated[2].content[1].text, b.content);
	assert.equal(a.content, "correct this");
	assert.deepEqual(project(annotated), annotated);
	assert.equal(entries.length, 2);
	assert.ok(!JSON.stringify(entries).includes(a.content));
	dispatch("agent_settled");
	dispatch("session_start");
	assert.deepEqual(project(messages), annotated);
	entries.length = 0;
	dispatch("session_tree");
	assert.deepEqual(project(messages), messages);
});

test("a stop request cannot create a continuation or erase another extension's proposal", () => {
	const { dispatch } = harness();
	const message = user("pause now");
	dispatch("input", { source: "interactive", streamingBehavior: "steer", text: message.content });
	dispatch("message_start", { message });
	dispatch("message_end", { message: { role: "assistant", stopReason: "stop" } });
	const proposal = { type: "custom", customType: "other", data: {} };
	const event = { entries: [proposal], outcome: "completed", continue: false };
	assert.equal(dispatch("agent_before_settle", event, { signal: { aborted: true } }), undefined);
	assert.equal(dispatch("agent_before_settle", event, { hasPendingMessages: () => true }), undefined);
	assert.equal(dispatch("agent_before_settle", { ...event, continue: true }), undefined);
	const result = dispatch("agent_before_settle", event);
	assert.equal(result.continue, undefined);
	assert.equal(result.entries[0], proposal);
	assert.equal(result.entries[1].data.firstReply, "stop");
	assert.equal(dispatch("agent_before_settle", event), undefined);
});

test("ordinary prompts, follow-ups, extension inputs, slash commands and cleared queues are not steers", () => {
	const { dispatch, entries } = harness();
	for (const [source, streamingBehavior, text] of [["rpc", undefined, "ask"], ["rpc", "followUp", "later"],
		["extension", "steer", "private"], ["interactive", "steer", "/skill:test"]] as const) {
		dispatch("input", { source, streamingBehavior, text });
		dispatch("message_start", { message: user(text) });
	}
	dispatch("input", { source: "rpc", streamingBehavior: "steer", text: "dropped" });
	dispatch("agent_settled");
	dispatch("message_start", { message: user("dropped") });
	assert.deepEqual(entries, []);
});
