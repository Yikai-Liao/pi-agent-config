/**
 * OpenAI Responses sticky session affinity & debounced cross-org reasoning poison guard.
 *
 * 1. Sticky routing headers (`before_provider_headers`):
 *    Pi sends `session-id` (hyphen) on OpenAI Responses requests, whereas official Codex CLI
 *    and Sub2API (`OpenAIGatewayService.GenerateSessionHash`) key sticky upstream OAuth account
 *    selection off `session_id` (underscore) and `conversation_id`. Supplying both headers
 *    keeps a logical conversation pinned to one upstream OpenAI organization.
 *
 * 2. Debounced `organization_mismatch` reasoning pruning (`before_provider_request`):
 *    When an upstream pool permanently fails over to another OpenAI organization, encrypted
 *    `rs_...` reasoning items from the previous org are rejected on ingest with
 *    `organization_mismatch`, invalidating the prefix cache after that item on every turn.
 *    Pruning after 1 mismatch would break the original org's KV cache under transient
 *    `Org A <-> Org B` ping-pong, so an item ID is latched for removal only after
 *    `MIN_CONSECUTIVE_ORG_MISMATCHES` (3) consecutive completed provider responses
 *    (including `toolUse` steps, since each `POST /v1/responses` request is routed
 *    independently by the upstream gateway; `aborted`/`error` attempts are ignored)
 *    report `organization_mismatch` for that exact ID.
 */
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

export const MIN_CONSECUTIVE_ORG_MISMATCHES = 3;

export interface ModelLike {
	provider?: string;
	api?: string;
	id?: string;
}

export function isOpenAiResponsesModel(model: ModelLike | undefined): boolean {
	return (
		model?.api === "openai-responses" ||
		model?.api === "openai-codex-responses" ||
		model?.api === "azure-openai-responses"
	);
}

function hasExplicitHeaderCaseInsensitive(headers: Record<string, string | null | undefined>, target: string): boolean {
	const expected = target.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === expected && value !== undefined) {
			return true;
		}
	}
	return false;
}

function nonEmptyHeaderCaseInsensitive(
	headers: Record<string, string | null | undefined>,
	target: string,
): string | undefined {
	const expected = target.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === expected && typeof value === "string") {
			const trimmed = value.trim();
			if (trimmed) return trimmed;
		}
	}
	return undefined;
}

export function applyStickySessionHeaders(
	headers: Record<string, string | null | undefined>,
	sessionId: string | undefined,
	model: ModelLike | undefined,
): void {
	if (!isOpenAiResponsesModel(model)) return;
	// Honor a per-request session-id header if Pi's runtime populated one for a sub-session,
	// falling back to the main sessionId.
	const trimmed = nonEmptyHeaderCaseInsensitive(headers, "session-id") ?? sessionId?.trim();
	if (!trimmed) return;
	if (!hasExplicitHeaderCaseInsensitive(headers, "session_id")) {
		headers.session_id = trimmed;
	}
	if (!hasExplicitHeaderCaseInsensitive(headers, "conversation_id")) {
		headers.conversation_id = trimmed;
	}
}

function extractOrgMismatchReasoningIds(diagnostics: unknown): Set<string> {
	const ids = new Set<string>();
	if (!Array.isArray(diagnostics)) return ids;
	for (const diag of diagnostics) {
		if (!diag || typeof diag !== "object") continue;
		const rec = diag as { type?: unknown; details?: { transformations?: unknown } };
		if (rec.type !== "openai_input_transformations") continue;
		const transformations = rec.details?.transformations;
		if (!Array.isArray(transformations)) continue;
		for (const item of transformations) {
			if (!item || typeof item !== "object") continue;
			const tr = item as { type?: unknown; id?: unknown; action?: unknown; reason?: unknown };
			if (
				tr.type === "reasoning" &&
				tr.action === "removed" &&
				tr.reason === "organization_mismatch" &&
				typeof tr.id === "string" &&
				tr.id.startsWith("rs_")
			) {
				ids.add(tr.id);
			}
		}
	}
	return ids;
}

export function collectLatchedOrgMismatchReasoningIds(
	entries: readonly SessionEntry[],
	targetModel: ModelLike | undefined,
	minConsecutiveResponses = MIN_CONSECUTIVE_ORG_MISMATCHES,
): Set<string> {
	const latched = new Set<string>();
	if (!isOpenAiResponsesModel(targetModel) || minConsecutiveResponses < 1) return latched;

	const streakById = new Map<string, number>();
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message as {
			role?: unknown;
			provider?: unknown;
			api?: unknown;
			stopReason?: unknown;
			diagnostics?: unknown;
		};
		if (msg.role !== "assistant") continue;
		if (targetModel?.provider && msg.provider !== targetModel.provider) continue;
		if (targetModel?.api && msg.api !== targetModel.api) continue;
		if (msg.stopReason === "aborted" || msg.stopReason === "error") continue;

		const mismatchIds = extractOrgMismatchReasoningIds(msg.diagnostics);

		for (const [id, streak] of [...streakById.entries()]) {
			if (latched.has(id)) continue;
			if (mismatchIds.has(id)) {
				const next = streak + 1;
				streakById.set(id, next);
				if (next >= minConsecutiveResponses) {
					latched.add(id);
				}
			} else {
				streakById.delete(id);
			}
		}

		for (const id of mismatchIds) {
			if (latched.has(id) || streakById.has(id)) continue;
			if (minConsecutiveResponses === 1) {
				latched.add(id);
			} else {
				streakById.set(id, 1);
			}
		}
	}

	return latched;
}

export function stripLatchedReasoningItems(
	payload: unknown,
	latchedIds: ReadonlySet<string>,
): Record<string, unknown> | undefined {
	if (latchedIds.size === 0 || !payload || typeof payload !== "object" || Array.isArray(payload)) {
		return undefined;
	}
	const body = payload as Record<string, unknown>;
	if (!Array.isArray(body.input)) return undefined;

	const nextInput = body.input.filter((item) => {
		if (!item || typeof item !== "object") return true;
		const rec = item as { type?: unknown; id?: unknown };
		return !(rec.type === "reasoning" && typeof rec.id === "string" && latchedIds.has(rec.id));
	});

	return nextInput.length === body.input.length ? undefined : { ...body, input: nextInput };
}

export default function openaiSessionAffinityExtension(pi: ExtensionAPI): void {
	pi.on("before_provider_headers", (event, ctx) => {
		applyStickySessionHeaders(
			event.headers as Record<string, string | null | undefined>,
			ctx.sessionManager.getSessionId(),
			ctx.model,
		);
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (!isOpenAiResponsesModel(ctx.model)) return undefined;
		const projectedEntries = ctx.sessionManager.buildSessionProjection().entries.map((e) => e.sourceEntry);
		const latchedIds = collectLatchedOrgMismatchReasoningIds(projectedEntries, ctx.model);
		return stripLatchedReasoningItems(event.payload, latchedIds);
	});
}
