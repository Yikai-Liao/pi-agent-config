import assert from "node:assert/strict";
import test from "node:test";
import {
	applyStickySessionHeaders,
	collectLatchedOrgMismatchReasoningIds,
	stripLatchedReasoningItems,
} from "../extensions/openai-session-affinity.ts";

const OPENAI_MODEL = { provider: "openai", api: "openai-responses", id: "gpt-6.3-astra" };
const GEMINI_MODEL = { provider: "google-ai-ultra", api: "google-interactions", id: "gemini-4-carbon" };

function makeAssistantEntry(
	id: string,
	mismatchIds: string[],
	stopReason: string = "toolUse",
	provider = "openai",
	api = "openai-responses",
): any {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		message: {
			role: "assistant",
			provider,
			api,
			model: "gpt-6.3-astra",
			stopReason,
			content: [],
			...(mismatchIds.length > 0
				? {
						diagnostics: [
							{
								type: "openai_input_transformations",
								timestamp: Date.now(),
								details: {
									transformations: mismatchIds.map((rid) => ({
										type: "reasoning",
										id: rid,
										action: "removed",
										reason: "organization_mismatch",
									})),
								},
							},
						],
					}
				: {}),
		},
	};
}

test("applyStickySessionHeaders sets session_id and conversation_id for OpenAI Responses while respecting existing or explicitly-deleted (null) headers", () => {
	const h1: Record<string, string | null | undefined> = { "session-id": "sid-123" };
	applyStickySessionHeaders(h1, "sid-123", OPENAI_MODEL);
	assert.equal(h1.session_id, "sid-123");
	assert.equal(h1.conversation_id, "sid-123");

	const hChild: Record<string, string | null | undefined> = { "Session-Id": "  child-sid-999  " };
	applyStickySessionHeaders(hChild, "parent-sid-123", { provider: "azure", api: "azure-openai-responses", id: "gpt" });
	assert.equal(hChild.session_id, "child-sid-999");
	assert.equal(hChild.conversation_id, "child-sid-999");

	const hAbsent: Record<string, string | null | undefined> = {};
	applyStickySessionHeaders(hAbsent, "fallback-sid-456", {
		provider: "openai-codex",
		api: "openai-codex-responses",
		id: "codex",
	});
	assert.equal(hAbsent.session_id, "fallback-sid-456");
	assert.equal(hAbsent.conversation_id, "fallback-sid-456");

	const hBlankSessionHeader: Record<string, string | null | undefined> = { "session-id": "   " };
	applyStickySessionHeaders(hBlankSessionHeader, "fallback-sid-789", OPENAI_MODEL);
	assert.equal(hBlankSessionHeader.session_id, "fallback-sid-789");
	assert.equal(hBlankSessionHeader.conversation_id, "fallback-sid-789");

	const hCustom: Record<string, string | null | undefined> = { Session_Id: "", conversation_id: null };
	applyStickySessionHeaders(hCustom, "sid-123", OPENAI_MODEL);
	assert.equal(hCustom.Session_Id, "");
	assert.equal(hCustom.session_id, undefined);
	assert.equal(hCustom.conversation_id, null);

	const hGemini: Record<string, string | null | undefined> = {};
	applyStickySessionHeaders(hGemini, "sid-123", GEMINI_MODEL);
	assert.deepEqual(hGemini, {});
});

test("collectLatchedOrgMismatchReasoningIds ignores ping-pong oscillation (<3 consecutive) and non-rs_ IDs", () => {
	const pingPong = [
		makeAssistantEntry("e1", []),
		makeAssistantEntry("e2", ["rs_org_a", "other_item"]),
		makeAssistantEntry("e3", ["rs_org_a", "other_item"]),
		makeAssistantEntry("e4", ["other_item"]), // rs_org_a recovered on Org A -> resets; other_item is non-rs_ -> ignored
		makeAssistantEntry("e5", ["rs_org_a"]),
		makeAssistantEntry("e6", ["rs_org_a"]),
	];
	const latched = collectLatchedOrgMismatchReasoningIds(pingPong, OPENAI_MODEL);
	assert.equal(latched.size, 0);
});

test("collectLatchedOrgMismatchReasoningIds latches after 3 consecutive mismatches and stays latched after pruning", () => {
	const permanentFailover = [
		makeAssistantEntry("e1", []),
		makeAssistantEntry("e2", ["rs_org_a"]),
		makeAssistantEntry("e3", ["rs_org_a"]),
		makeAssistantEntry("e4", ["rs_org_a", "rs_recent"]),
		makeAssistantEntry("e5", [], "error"),
		makeAssistantEntry("e6", []),
	];
	const latched = collectLatchedOrgMismatchReasoningIds(permanentFailover, OPENAI_MODEL);
	assert.deepEqual([...latched], ["rs_org_a"]);

	const payload = {
		model: "gpt-6.3-astra",
		input: [
			{ role: "developer", content: "sys" },
			{ type: "reasoning", id: "rs_org_a", encrypted_content: "blob_a" },
			{ type: "reasoning", id: "rs_org_b", encrypted_content: "blob_b" },
			{ role: "user", content: "hi" },
		],
	};
	const stripped = stripLatchedReasoningItems(payload, latched);
	assert.deepEqual(stripped?.input, [
		{ role: "developer", content: "sys" },
		{ type: "reasoning", id: "rs_org_b", encrypted_content: "blob_b" },
		{ role: "user", content: "hi" },
	]);
	assert.equal(stripLatchedReasoningItems(stripped, latched), undefined);
});
