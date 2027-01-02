/**
 * Deterministic threshold session compaction extension for Pi.
 *
 * 1. Configurable threshold & kept-suffix budgets via options, environment variables,
 *    settings.json ("pi-self-compact" and "compaction"), and per-model overrides
 *    (defaults: 250,000 threshold tokens and 8,000 kept recent tokens).
 * 2. OpenAI Responses (openai-responses / openai-codex-responses): full-window Remote V2
 *    encrypted compaction (0..T -> type:"compaction") paired with the verbatim recent
 *    suffix dynamically bracketed in <suffix_in_previous_context>...</suffix_in_previous_context>
 *    at request projection time (zero session-tree custom_message or context_edit pollution).
 *    Manual /compact <customInstructions>, non-OpenAI providers, and proxies without
 *    compaction_trigger use warm-prefix checkpoint summarization on the evicted prefix [0..cut).
 * 3. Optional skill ledger: classify only live skills with explicit evidence or ongoing state.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { applyStickySessionHeaders } from "../openai-session-affinity.ts";
import { deliveredSteers, projectSteers } from "../steer-continuity.ts";
import {
  collapseSystemMessages,
  contentText,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  buildSessionProjection,
  convertToLlm,
  estimateTokens,
  findCutPoint,
  parseSkillBlock,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ProjectedSessionEntry,
  type SessionEntry,
  type SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";

export const DEFAULT_THRESHOLD_TOKENS = 250_000;
export const SUFFIX_OPEN_TAG = "<suffix_in_previous_context>";
export const SUFFIX_CLOSE_TAG = "</suffix_in_previous_context>";

export type SkillStatus = "ACTIVE" | "ON_DEMAND" | "COMPLETED" | "IRRELEVANT";

export interface SkillLedgerItem {
  name: string;
  status: SkillStatus;
  note: string;
}

export interface ModelIdentity {
  provider?: string;
  api?: string;
  id: string;
}

interface CompactionMetrics {
  projectionVersion?: number;
  hook: "turn_end" | "session_before_compact";
  thresholdTokens: number;
  effectiveThresholdTokens: number;
  reserveTokens: number;
  keepRecentTokens: number;
  keptTokensEstimate: number;
  elapsedMs: number;
}

export interface RemoteV2Details {
  metrics?: CompactionMetrics;
  kind: "openai-remote-v2";
  marker: string;
  provider: string;
  api: string;
  model: string;
  id?: string;
  encryptedContent: string;
  trigger: string;
  hasTaggedSuffix: boolean;
  skillLedger?: string;
  skills?: SkillLedgerItem[];
}

export interface WarmPrefixSummaryDetails {
  metrics?: CompactionMetrics;
  kind: "warm-prefix-summary";
  provider: string;
  api: string;
  model: string;
  trigger: string;
  skills?: SkillLedgerItem[];
}

export type SelfCompactDetails = RemoteV2Details | WarmPrefixSummaryDetails;

export interface SelfCompactOptions {
  thresholdTokens?: number;
  keepRecentTokens?: number;
  skillLedger?: boolean;
}

export interface CompactionPlan {
  firstKeptEntryId: string | null;
  hasKeptSuffix: boolean;
  keptTokensEstimate: number;
  tokensBefore: number;
  fullMessages: Message[];
  evictedPrefixMessages: Message[];
  windowEntries: ProjectedSessionEntry[];
  previousV2?: RemoteV2Details;
  previousSkills: SkillLedgerItem[];
}

interface CompactionOutcome {
  summary: string;
  firstKeptEntryId: string | null;
  tokensBefore: number;
  usage?: Usage;
  details: SelfCompactDetails;
}

const VALID_SKILL_STATUSES = new Set<SkillStatus>(["ACTIVE", "ON_DEMAND", "COMPLETED", "IRRELEVANT"]);

const SUMMARIZE_PROMPT = `Evaluate the conversation history above and write a faithful checkpoint summary that REPLACES it before the kept recent turns.
1. Preserve only explicitly verified facts, exact identifiers, file paths, parameter values, command outcomes, and active constraints.
2. When later user messages correct or override earlier instructions, keep the active superseded state and drop obsolete instructions.
3. Never fabricate, guess, or infer unstated facts; omit uncertain details.
4. Output the checkpoint text directly without surrounding XML wrapper tags.`;

const SKILL_TRIAGE_HEADER = `Classify ONLY the listed skills based on the conversation above.
Assign each listed skill to one of these four statuses:
- ACTIVE: governs active work and remains needed next turn (state current purpose or sub-goal)
- ON_DEMAND: not needed right now, but needed at a specific later phase (state the exact future phase or trigger to read it)
- COMPLETED: already used and finished for this task (state brief outcome)
- IRRELEVANT: inspected earlier and unrelated to this task; skip re-reading (state brief reason)
Output strictly one line per listed skill with no preamble or extra text:
<skill-name>: <ACTIVE|ON_DEMAND|COMPLETED|IRRELEVANT> -- <concise note>`;

function parseIntBound(val: unknown, min: number): number | undefined {
  if (typeof val === "number") {
    return Number.isSafeInteger(val) && val >= min ? val : undefined;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= min ? parsed : undefined;
  }
  return undefined;
}

export function resolveCompactionBudgets(
  options: SelfCompactOptions,
  rawSettings: unknown,
  model?: Pick<Model<Api>, "provider" | "id">,
) {
  const root = (rawSettings && typeof rawSettings === "object" ? rawSettings : {}) as Record<string, any>;
  const ext = root["pi-self-compact"];
  const comp = root.compaction;
  const key = model ? `${model.provider}/${model.id}` : undefined;
  const extOverride = key ? ext?.modelOverrides?.[key] : undefined;
  const compOverride = key ? comp?.modelOverrides?.[key] : undefined;

  const thresholdTokens =
    parseIntBound(options.thresholdTokens, 1) ??
    parseIntBound(process.env.PI_COMPACT_THRESHOLD_TOKENS, 1) ??
    parseIntBound(extOverride?.thresholdTokens, 1) ??
    parseIntBound(ext?.thresholdTokens, 1) ??
    parseIntBound(compOverride?.thresholdTokens, 1) ??
    parseIntBound(comp?.thresholdTokens, 1) ??
    DEFAULT_THRESHOLD_TOKENS;

  const keepRecentTokens =
    parseIntBound(options.keepRecentTokens, 0) ??
    parseIntBound(process.env.PI_COMPACT_KEEP_RECENT_TOKENS, 0) ??
    parseIntBound(extOverride?.keepRecentTokens, 0) ??
    parseIntBound(ext?.keepRecentTokens, 0) ??
    parseIntBound(compOverride?.keepRecentTokens, 0) ??
    parseIntBound(comp?.keepRecentTokens, 0) ??
    8_000;

  // Use Pi's exact model key, validation and defaults, without opening settings files.
  const reserveTokens = SettingsManager.inMemory({ compaction: comp }).getCompactionReserveTokens(model);
  const skillLedger = (options.skillLedger ?? extOverride?.skillLedger ?? ext?.skillLedger) === true;
  return { thresholdTokens, keepRecentTokens, reserveTokens, skillLedger };
}

export function stripThinkBlocks(input: string): string {
  let out = input;
  while (true) {
    const lower = out.toLowerCase();
    const start = lower.indexOf("<think>");
    if (start < 0) return out;
    const end = lower.indexOf("</think>", start + 7);
    if (end < 0) return out.slice(0, start);
    out = out.slice(0, start) + out.slice(end + 8);
  }
}

function isOpenAiResponsesApi(api: string | undefined): boolean {
  return api === "openai-responses" || api === "openai-codex-responses";
}

function matchesRemoteV2Model(details: Partial<RemoteV2Details>, target?: ModelIdentity | string): boolean {
  if (!target) return false;
  const norm: ModelIdentity = typeof target === "string" ? { id: target } : target;
  if (details.model !== norm.id) return false;
  if (norm.api !== undefined) {
    if (!isOpenAiResponsesApi(norm.api) || details.api !== norm.api) return false;
  } else if (details.api !== undefined && !isOpenAiResponsesApi(details.api)) {
    return false;
  }
  if (norm.provider !== undefined && details.provider !== norm.provider) {
    return false;
  }
  return true;
}

function extractStoredSkills(entry: SessionEntry | undefined): SkillLedgerItem[] {
  if (entry?.type !== "compaction") return [];
  const raw = (entry as { details?: { skills?: unknown } }).details?.skills;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (x): x is SkillLedgerItem =>
      Boolean(x) &&
      typeof x.name === "string" &&
      VALID_SKILL_STATUSES.has(x.status) &&
      typeof x.note === "string",
  );
}

function findLatestCompactionIndex(branch: readonly SessionEntry[]): number {
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i].type === "compaction") return i;
  }
  return -1;
}

export function findLatestRemoteV2(
  branch: readonly SessionEntry[],
  targetModel?: ModelIdentity | string,
): RemoteV2Details | undefined {
  const idx = findLatestCompactionIndex(branch);
  if (idx < 0) return undefined;
  const details = (branch[idx] as { details?: Partial<RemoteV2Details> }).details;
  if (details?.kind !== "openai-remote-v2" || !details.marker || !details.encryptedContent) {
    return undefined;
  }
  return matchesRemoteV2Model(details, targetModel) ? (details as RemoteV2Details) : undefined;
}

function makeTagUserMessage(tag: string): Message {
  return {
    role: "user",
    content: [{ type: "text", text: tag }],
    timestamp: 0,
  };
}

function messageHasExactText(msg: unknown, expected: string): boolean {
  if (!msg || typeof msg !== "object") return false;
  const rec = msg as { role?: unknown; content?: unknown };
  if (rec.role !== "user") return false;
  if (typeof rec.content === "string") return rec.content === expected;
  return (
    Array.isArray(rec.content) &&
    rec.content.length === 1 &&
    typeof rec.content[0]?.text === "string" &&
    rec.content[0].text === expected
  );
}

function itemHasMarker(item: unknown, marker: string): boolean {
  if (!item || typeof item !== "object") return false;
  const rec = item as { role?: unknown; content?: unknown };
  if (rec.role !== "user") return false;
  if (typeof rec.content === "string") return rec.content.includes(marker);
  return Array.isArray(rec.content) && rec.content.some((p) => typeof p?.text === "string" && p.text.includes(marker));
}

export function bracketContextSuffixMessages(
  messages: readonly AgentMessage[],
  branch: SessionEntry[],
  targetModel?: ModelIdentity | string,
): AgentMessage[] | undefined {
  const compIdx = findLatestCompactionIndex(branch);
  if (compIdx < 0) return undefined;
  const v2 = findLatestRemoteV2(branch, targetModel);
  if (!v2 || !v2.hasTaggedSuffix) return undefined;

  const preIds = new Set<string>();
  for (let i = 0; i < compIdx; i++) preIds.add(branch[i].id);
  const projection = buildSessionProjection(branch);
  let keptMessageCount = 0;
  for (let i = 1; i < projection.entries.length; i++) {
    const entry = projection.entries[i];
    if (!preIds.has(entry.sourceEntry.id)) continue;
    for (const msg of entry.messages) {
      if (msg.role !== "system") keptMessageCount += 1;
    }
  }
  if (keptMessageCount <= 0) return undefined;

  const markerIdx = messages.findIndex(
    (m) =>
      m.role === "compactionSummary" &&
      typeof (m as { summary?: unknown }).summary === "string" &&
      (m as { summary: string }).summary.includes(v2.marker),
  );
  if (markerIdx < 0 || markerIdx + 1 + keptMessageCount > messages.length) return undefined;
  if (messageHasExactText(messages[markerIdx + 1], SUFFIX_OPEN_TAG)) return undefined;

  const next = [...messages];
  next.splice(markerIdx + 1 + keptMessageCount, 0, makeTagUserMessage(SUFFIX_CLOSE_TAG));
  next.splice(markerIdx + 1, 0, makeTagUserMessage(SUFFIX_OPEN_TAG));
  return next;
}

export function injectRemoteV2Blob(
  payload: unknown,
  v2: RemoteV2Details | undefined,
  includeSkillLedger = true,
): Record<string, unknown> | undefined {
  if (!v2 || !payload || typeof payload !== "object") return undefined;
  const body = payload as Record<string, unknown>;
  if (body.model !== v2.model || !Array.isArray(body.input)) return undefined;
  const idx = body.input.findIndex((item) => itemHasMarker(item, v2.marker));
  if (idx < 0) return undefined;

  const nextInput = [...body.input];
  // Pi binds effort to retained replies and to the next request. Look past
  // those updates for an existing tag, but never consume them with the marker.
  let nextMessage = idx + 1;
  while ((nextInput[nextMessage] as { type?: string } | undefined)?.type === "configuration_update") {
    nextMessage += 1;
  }
  const alreadyHasOpenTag = messageHasExactText(nextInput[nextMessage], SUFFIX_OPEN_TAG);
  const replacement: Record<string, unknown>[] = [{ type: "compaction", encrypted_content: v2.encryptedContent }];
  if (includeSkillLedger && v2.skillLedger) {
    replacement.push({ role: "user", content: [{ type: "input_text", text: v2.skillLedger }] });
  }
  if (v2.hasTaggedSuffix && !alreadyHasOpenTag) {
    replacement.push({ role: "user", content: [{ type: "input_text", text: SUFFIX_OPEN_TAG }] });
  }
  nextInput.splice(idx, 1, ...replacement);
  return { ...body, input: nextInput };
}

function isOngoingSkill(skill: SkillLedgerItem): boolean {
  return skill.status === "ACTIVE" || skill.status === "ON_DEMAND";
}

function skillPaths(path: string, cwd: string): string[] {
  if (!path || path.startsWith("<") || path.startsWith("builtin:")) return [];
  let absolute: string;
  try {
    if (path.startsWith("file://")) absolute = fileURLToPath(path);
    else if (path.startsWith("~/")) absolute = resolve(homedir(), path.slice(2));
    else absolute = resolve(cwd, path);
  } catch {
    return [];
  }
  try {
    const real = realpathSync(absolute);
    if (real !== absolute) return [absolute, real];
  } catch {
    // A successful historical read can outlive the file or mount.
  }
  return [absolute];
}

export function collectCandidateSkills(
  windowEntries: readonly ProjectedSessionEntry[],
  previousSkills: readonly SkillLedgerItem[],
  commands: readonly SlashCommandInfo[],
  cwd = process.cwd(),
): string[] {
  const live = new Set<string>();
  const byFile = new Map<string, string>();
  const byResourceDir = new Map<string, string>();
  for (const cmd of commands) {
    if (cmd.source !== "skill") continue;
    const name = cmd.name.replace(/^skill:/, "");
    if (!name) continue;
    live.add(name);
    for (const path of skillPaths(cmd.sourceInfo?.path ?? "", cwd)) {
      byFile.set(path, name);
      // sourceInfo.baseDir may cover the entire package, not this skill.
      if (basename(path).toLowerCase() === "skill.md") byResourceDir.set(dirname(path), name);
    }
  }
  if (!live.size) return [];
  const candidates = new Set<string>();
  for (const skill of previousSkills) {
    if (live.has(skill.name) && isOngoingSkill(skill)) candidates.add(skill.name);
  }

  function recordRead(path: unknown) {
    if (typeof path !== "string") return;
    const paths = skillPaths(path, cwd);
    for (const file of paths) {
      const name = byFile.get(file);
      if (name) {
        candidates.add(name);
        return;
      }
    }
    // Only conventional bundled resources, not arbitrary siblings or backup files.
    for (const file of paths) {
      for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) {
        if (!["references", "scripts", "assets"].includes(basename(dir))) continue;
        const name = byResourceDir.get(dirname(dir));
        if (name) {
          candidates.add(name);
          return;
        }
      }
    }
  }

  const pendingReads = new Map<string, unknown>();
  for (const entry of windowEntries) {
    for (const msg of entry.messages) {
      if (msg.role === "user") {
        const text = typeof msg.content === "string" ? msg.content : contentText(msg.content);
        const block = parseSkillBlock(text);
        if (block && skillPaths(block.location, cwd).some((file) => byFile.get(file) === block.name)) {
          candidates.add(block.name);
        }
        const invoked = /^\/skill:([^\s]+)(?:\s|$)/.exec(text)?.[1];
        if (invoked && live.has(invoked)) candidates.add(invoked);
      } else if (msg.role === "assistant") {
        pendingReads.clear();
        for (const part of msg.content) {
          if (part.type === "toolCall" && part.name === "read") pendingReads.set(part.id, part.arguments.path);
        }
      } else if (msg.role === "toolResult") {
        const path = pendingReads.get(msg.toolCallId);
        pendingReads.delete(msg.toolCallId);
        if (msg.isError !== false) continue;
        if (msg.toolName === "read") recordRead(path);
        if (msg.toolName === "codemode") {
          for (const call of msg.nestedCalls?.calls ?? []) {
            if (call.name === "read" && call.status === "ok") recordRead(call.arguments?.path);
          }
        }
      }
    }
  }
  return [...candidates];
}

export function parseSkillTriage(
  raw: string,
  candidates: readonly string[],
  previousSkills: readonly SkillLedgerItem[],
): SkillLedgerItem[] {
  const canonicalByLower = new Map(candidates.map((name) => [name.toLowerCase(), name]));
  const prevByName = new Map(previousSkills.map((item) => [item.name, item]));
  const parsed = new Map<string, SkillLedgerItem>();

  for (const rawLine of stripThinkBlocks(raw).split("\n")) {
    let line = rawLine.trim();
    while (line.startsWith("-") || line.startsWith("*")) line = line.slice(1).trim();
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const rawName = line.slice(0, colonIdx).trim().replace(/^`|`$/g, "");
    const canonicalName = canonicalByLower.get(rawName.toLowerCase());
    if (!canonicalName) continue;

    const rest = line.slice(colonIdx + 1).trim();
    let statusToken = "";
    let afterIdx = rest.length;
    for (let i = 0; i < rest.length; i++) {
      const ch = rest[i];
      if (ch === " " || ch === "\t" || ch === ":" || ch === "—" || (ch === "-" && rest[i + 1] === "-")) {
        afterIdx = i;
        break;
      }
      statusToken += ch;
    }
    const normalized = statusToken.toUpperCase().replaceAll("-", "_") as SkillStatus;
    if (!VALID_SKILL_STATUSES.has(normalized)) continue;

    let note = rest.slice(afterIdx).trim();
    while (note.startsWith("-") || note.startsWith("—") || note.startsWith(":")) note = note.slice(1).trim();
    parsed.set(canonicalName, {
      name: canonicalName,
      status: normalized,
      note: note || prevByName.get(canonicalName)?.note || normalized.toLowerCase(),
    });
  }

  return candidates.map(
    (name) => parsed.get(name) ?? prevByName.get(name) ?? { name, status: "ON_DEMAND", note: "touched before compaction" },
  );
}

export function formatSkillLedger(skills: readonly SkillLedgerItem[]): string {
  if (skills.length === 0) return "";
  return ["<skill_ledger>", ...skills.map((s) => `- ${s.name}: ${s.status} -- ${s.note}`), "</skill_ledger>"].join("\n");
}

// Registry streams bypass pi-subagents 0.91's context_with_system hook.
// Preserve provenance before convertToLlm turns all custom messages into users.
const subagentNotices = new Set([
  "subagent_supervisor_request", "subagent-supervisor-unanswered", "subagent-supervisor-blocked",
  "subagent-notify", "subagent-completion-unanswered", "subagent-completion-unhandled",
  "subagent-wait-subscription", "subagent-incremental-child-notify", "subagent-workflow-result-write-failed",
  "subagent-auto-resume", "subagent_control_notice", "subagent_steering_notice",
  "subagent_watchdog_warning", "subagent_watchdog_clarification", "subagent-compaction-resume",
  "subagent-slash-result", "subagent-slash-text-result", "subagents-admin",
]);

function compactionMessages(messages: readonly AgentMessage[]): Message[] {
  const visible: AgentMessage[] = [];
  for (const message of messages) {
    if (message.role !== "custom" || !subagentNotices.has(message.customType)) {
      visible.push(message);
      continue;
    }
    if (message.customType === "subagent-slash-text-result" && (message.details as { viewOnly?: boolean })?.viewOnly === true) {
      continue;
    }
    const open = `<pi_subagents_notice type="${message.customType}" origin="automated message from the pi-subagents extension, not typed by the user">\n`;
    const close = "\n</pi_subagents_notice>";
    visible.push({
      ...message,
      content: typeof message.content === "string"
        ? open + message.content + close
        : [{ type: "text", text: open }, ...message.content, { type: "text", text: close }],
    });
  }
  return convertToLlm(visible);
}

function projectSliceWithPreviousSuffixTags(
  slice: readonly ProjectedSessionEntry[],
  includeTags: boolean,
  prevPreIds: ReadonlySet<string>,
): Message[] {
  if (!includeTags || slice.length === 0) {
    return compactionMessages(slice.flatMap((e) => e.messages));
  }
  const headMsgs = compactionMessages(slice[0].messages);
  const keptMsgs = compactionMessages(
    slice
      .slice(1)
      .filter((e) => prevPreIds.has(e.sourceEntry.id))
      .flatMap((e) => e.messages),
  );
  const postMsgs = compactionMessages(
    slice
      .slice(1)
      .filter((e) => !prevPreIds.has(e.sourceEntry.id))
      .flatMap((e) => e.messages),
  );
  if (keptMsgs.length === 0) {
    return [...headMsgs, ...postMsgs];
  }
  return [...headMsgs, makeTagUserMessage(SUFFIX_OPEN_TAG), ...keptMsgs, makeTagUserMessage(SUFFIX_CLOSE_TAG), ...postMsgs];
}

export function buildCompactionPlan(
  branchEntries: SessionEntry[],
  keepRecentTokens: number,
  tokensBeforeOverride?: number,
  targetModel?: ModelIdentity | string,
  entries = buildSessionProjection(branchEntries).entries,
): CompactionPlan | undefined {
  if (branchEntries.length === 0) return undefined;
  let prevIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].sourceEntry.type === "compaction" && entries[i].messages.length > 0) {
      prevIdx = i;
      break;
    }
  }

  const sliceStart = prevIdx >= 0 ? prevIdx : 0;
  const boundaryStart = prevIdx >= 0 ? prevIdx + 1 : 0;
  const isVisible = (e: ProjectedSessionEntry) => e.messages.some((m) => m.role !== "system");

  let firstKeptEntryId: string | null;
  let keptIdx: number;
  if (keepRecentTokens === 0) {
    if (!entries.slice(boundaryStart, entries.length).some(isVisible)) return undefined;
    firstKeptEntryId = null;
    keptIdx = entries.length;
  } else {
    const cutSource = entries.map((e): SessionEntry =>
      e.sourceEntry.type !== "compaction" && e.messages.length === 0
        ? ({ ...e.sourceEntry, type: "context_edit", targetId: e.sourceEntry.id, replacement: null } as SessionEntry)
        : e.sourceEntry,
    );
    keptIdx = findCutPoint(cutSource, boundaryStart, entries.length, keepRecentTokens).firstKeptEntryIndex;
    if (keptIdx <= boundaryStart || keptIdx >= entries.length || !entries.slice(boundaryStart, keptIdx).some(isVisible)) {
      return undefined;
    }
    firstKeptEntryId = entries[keptIdx]?.sourceEntry.id ?? null;
    // Boundary preview IDs for proposed entries won't survive the actual commit.
    if (!firstKeptEntryId || !branchEntries.some((e) => e.id === firstKeptEntryId)) return undefined;
  }

  const hasKeptSuffix = firstKeptEntryId !== null && entries.slice(keptIdx, entries.length).some(isVisible);
  const estimate = (slice: ProjectedSessionEntry[]) =>
    slice.reduce((sum, e) => e.messages.reduce((n, m) => n + estimateTokens(m), sum), 0);
  const tokensBefore = tokensBeforeOverride ?? estimate(entries);
  const prevSource = prevIdx >= 0 ? entries[prevIdx].sourceEntry : undefined;
  const previousV2 = prevSource ? findLatestRemoteV2([prevSource], targetModel) : undefined;
  const prevPreIds = new Set<string>();
  if (prevSource) {
    const bIdx = branchEntries.findIndex((e) => e.id === prevSource.id);
    for (let i = 0; i < bIdx; i++) prevPreIds.add(branchEntries[i].id);
  }
  const includePrevTags = Boolean(previousV2?.hasTaggedSuffix);

  return {
    firstKeptEntryId,
    hasKeptSuffix,
    keptTokensEstimate: estimate(entries.slice(keptIdx)),
    tokensBefore,
    fullMessages: projectSliceWithPreviousSuffixTags(entries.slice(sliceStart, entries.length), includePrevTags, prevPreIds),
    evictedPrefixMessages: projectSliceWithPreviousSuffixTags(entries.slice(sliceStart, keptIdx), includePrevTags, prevPreIds),
    // A retained read from the last window is not a fresh invocation.
    windowEntries: entries.slice(boundaryStart).filter((e) => !prevPreIds.has(e.sourceEntry.id)),
    previousV2,
    previousSkills: extractStoredSkills(prevSource),
  };
}

async function safeStream(
  ctx: ExtensionContext,
  model: Model<Api>,
  messages: Message[],
  options: Parameters<ExtensionContext["modelRegistry"]["streamSimple"]>[2],
): Promise<AssistantMessage | undefined> {
  try {
    return await ctx.modelRegistry.streamSimple(model, { messages }, options).result();
  } catch {
    return undefined;
  }
}

async function triageSkills(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  model: Model<Api>,
  plan: CompactionPlan,
  signal: AbortSignal | undefined,
): Promise<SkillLedgerItem[]> {
  const candidates = collectCandidateSkills(plan.windowEntries, plan.previousSkills, pi.getCommands(), ctx.cwd);
  if (candidates.length === 0) return [];

  const ongoing = plan.previousSkills.filter(isOngoingSkill);
  const prevByName = new Map(ongoing.map((s) => [s.name, s]));
  const lines = candidates.map((name) => {
    const prev = prevByName.get(name);
    return prev ? `- ${name} (previous: ${prev.status} -- ${prev.note})` : `- ${name}`;
  });
  const promptMessage: Message = {
    role: "user",
    content: [{ type: "text", text: `${SKILL_TRIAGE_HEADER}\n\nSkills to classify:\n${lines.join("\n")}` }],
    timestamp: Date.now(),
  };
  const res = await safeStream(ctx, model, [...plan.fullMessages, promptMessage], {
    toolChoice: "none",
    reasoning: "low",
    sessionId: ctx.sessionManager.getSessionId(),
    signal,
    // The prompt already contains the relevant prior notes; don't replay retired ones.
    onPayload: (raw) => injectRemoteV2Blob(raw, plan.previousV2, false),
  });
  if (res?.usage) {
    pi.appendUsage({ kind: "skill_triage", provider: model.provider, model: model.id, usage: res.usage });
  }
  return parseSkillTriage(res?.stopReason === "stop" ? contentText(res.content) : "", candidates, ongoing);
}

async function tryOpenAiRemoteV2(
  ctx: ExtensionContext,
  model: Model<Api>,
  plan: CompactionPlan,
  skills: SkillLedgerItem[],
  signal: AbortSignal | undefined,
  trigger: string,
  includeSkillLedger: boolean,
): Promise<CompactionOutcome | undefined> {
  if (!isOpenAiResponsesApi(model.api)) return undefined;
  let captured: { id?: string; encrypted_content: string } | undefined;
  // Registry calls bypass the agent's context and header hooks. Pi folds system/tool
  // updates into the head only when a context hook changes the visible conversation.
  const sessionId = ctx.sessionManager.getSessionId();
  const delivered = deliveredSteers(ctx.sessionManager.getBranch());
  const projected = projectSteers(plan.fullMessages, delivered);
  const changed = plan.previousV2?.hasTaggedSuffix || projected.some((m, i) => m !== plan.fullMessages[i]);
  const messages = changed ? collapseSystemMessages(normalizeContext({ messages: projected })).messages : projected;
  const res = await safeStream(ctx, model, messages, {
    reasoning: ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? ctx.thinkingLevel : undefined,
    sessionId,
    transformHeaders(headers) {
      applyStickySessionHeaders(headers, sessionId, model);
      return headers;
    },
    signal,
    transport: "sse",
    onPayload: (raw) => {
      const base = (injectRemoteV2Blob(raw, plan.previousV2, includeSkillLedger) ?? raw) as Record<string, unknown>;
      if (!Array.isArray(base.input)) return undefined;
      const nextInput = [...base.input];
      while (nextInput.length > 0 && (nextInput[nextInput.length - 1] as { type?: string })?.type === "configuration_update") {
        nextInput.pop();
      }
      nextInput.push({ type: "compaction_trigger" });
      const { max_output_tokens: _m, tool_choice: _tc, context_management: _cm, ...rest } = base;
      return { ...rest, stream: true, store: false, input: nextInput };
    },
    onProviderStreamEvent: (data) => {
      const ev = data as {
        type?: string;
        item?: { type?: string; id?: string; encrypted_content?: string };
        response?: { output?: Array<{ type?: string; id?: string; encrypted_content?: string }> };
      };
      if (ev?.type === "response.output_item.done" && ev.item?.type === "compaction" && ev.item.encrypted_content) {
        captured = { id: ev.item.id, encrypted_content: ev.item.encrypted_content };
      } else if (ev?.type === "response.completed" && !captured) {
        const item = (ev.response?.output ?? []).find((out) => out?.type === "compaction" && out.encrypted_content);
        if (item?.encrypted_content) captured = { id: item.id, encrypted_content: item.encrypted_content };
      }
    },
  });
  if (!res || res.stopReason !== "stop" || !captured?.encrypted_content) return undefined;

  const marker = "[OpenAI Remote V2 encrypted compaction " + (captured.id ?? String(Date.now())) + "]";
  const skillLedger = formatSkillLedger(skills);
  return {
    summary: skillLedger ? `${marker}\n\n${skillLedger}` : marker,
    firstKeptEntryId: plan.firstKeptEntryId,
    tokensBefore: plan.tokensBefore,
    usage: res.usage,
    details: {
      kind: "openai-remote-v2",
      marker,
      provider: model.provider,
      api: model.api,
      model: model.id,
      id: captured.id,
      encryptedContent: captured.encrypted_content,
      trigger,
      hasTaggedSuffix: plan.hasKeptSuffix,
      ...(skillLedger ? { skillLedger } : {}),
      ...(skills.length > 0 ? { skills } : {}),
    },
  };
}

type Budgets = ReturnType<typeof resolveCompactionBudgets>;

function effectiveThreshold(model: Model<Api>, budgets: Budgets): number {
  return Math.min(budgets.thresholdTokens, Math.max(0, model.contextWindow - budgets.reserveTokens));
}

async function runCompaction(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  plan: CompactionPlan,
  customInstructions: string | undefined,
  signal: AbortSignal | undefined,
  trigger: string,
  hook: CompactionMetrics["hook"],
  budgets: Budgets,
): Promise<CompactionOutcome | undefined> {
  const model = ctx.model;
  if (!model || signal?.aborted) return undefined;
  const started = performance.now();
  const metrics = (): CompactionMetrics => ({
    projectionVersion: 2,
    hook,
    thresholdTokens: budgets.thresholdTokens,
    effectiveThresholdTokens: effectiveThreshold(model, budgets),
    reserveTokens: budgets.reserveTokens,
    keepRecentTokens: budgets.keepRecentTokens,
    keptTokensEstimate: plan.keptTokensEstimate,
    elapsedMs: Math.round(performance.now() - started),
  });

  const skills = budgets.skillLedger ? await triageSkills(pi, ctx, model, plan, signal) : [];
  if (signal?.aborted) return undefined;

  const trimmedCustom = customInstructions?.trim();
  if (!trimmedCustom) {
    const v2Result = await tryOpenAiRemoteV2(ctx, model, plan, skills, signal, trigger, budgets.skillLedger);
    if (signal?.aborted) return undefined;
    if (v2Result) {
      v2Result.details.metrics = metrics();
      return v2Result;
    }
  }

  const promptText = trimmedCustom
    ? SUMMARIZE_PROMPT + "\n\nAdditional focus: " + trimmedCustom
    : SUMMARIZE_PROMPT;
  const res = await safeStream(
    ctx,
    model,
    [...plan.evictedPrefixMessages, { role: "user", content: [{ type: "text", text: promptText }], timestamp: Date.now() }],
    {
      toolChoice: "none",
      reasoning: "low",
      sessionId: ctx.sessionManager.getSessionId(),
      signal,
      onPayload: (raw) => injectRemoteV2Blob(raw, plan.previousV2, budgets.skillLedger),
    },
  );
  if (signal?.aborted || !res || res.stopReason !== "stop") return undefined;
  const summaryText = stripThinkBlocks(contentText(res.content)).trim();
  if (!summaryText) return undefined;
  const skillLedger = formatSkillLedger(skills);
  return {
    summary: skillLedger ? `${summaryText}\n\n${skillLedger}` : summaryText,
    firstKeptEntryId: plan.firstKeptEntryId,
    tokensBefore: plan.tokensBefore,
    usage: res.usage,
    details: {
      kind: "warm-prefix-summary",
      metrics: metrics(),
      provider: model.provider,
      api: model.api,
      model: model.id,
      trigger,
      ...(skills.length > 0 ? { skills } : {}),
    },
  };
}

export function createSelfCompactExtension(options: SelfCompactOptions = {}) {
  return function piSelfCompact(pi: ExtensionAPI): void {
    pi.on("context", (event, ctx) => {
      const next = bracketContextSuffixMessages(event.messages, ctx.sessionManager.getBranch(), ctx.model);
      return next ? { messages: next } : undefined;
    });

    pi.on("before_provider_request", (event, ctx) => {
      const latestV2 = findLatestRemoteV2(ctx.sessionManager.getBranch(), ctx.model);
      return injectRemoteV2Blob(event.payload, latestV2);
    });

    pi.on("session_before_compact", async (event, ctx) => {
      const budgets = resolveCompactionBudgets(options, pi.getSettings(), ctx.model);
      budgets.reserveTokens = event.preparation.settings?.reserveTokens ?? budgets.reserveTokens;
      let plan = buildCompactionPlan(
        event.branchEntries,
        budgets.keepRecentTokens,
        event.preparation.tokensBefore,
        ctx.model,
      );
      if (!plan && event.reason === "overflow" && budgets.keepRecentTokens > 0) {
        budgets.keepRecentTokens = 0;
        plan = buildCompactionPlan(event.branchEntries, 0, event.preparation.tokensBefore, ctx.model);
      }
      if (!plan) return { cancel: true };
      const out = await runCompaction(
        pi, ctx, plan, event.customInstructions, event.signal, event.reason, "session_before_compact", budgets,
      );
      if (!out) return event.signal.aborted ? { cancel: true } : undefined;
      return {
        compaction: {
          summary: out.summary,
          firstKeptEntryId: out.firstKeptEntryId as unknown as string,
          tokensBefore: out.tokensBefore,
          usage: out.usage,
          details: out.details,
        },
      };
    });

    pi.on("turn_end", async (event, ctx) => {
      const prior = event.entries ?? [];
      if (prior.some((entry) => entry.type === "compaction")) return undefined;
      const model = ctx.model;
      const rawSettings = pi.getSettings();
      const compactionSettings = rawSettings.compaction;
      if (event.outcome !== "completed" || !model || compactionSettings?.enabled === false) return undefined;

      const budgets = resolveCompactionBudgets(options, rawSettings, model);
      const reported = ctx.getContextUsage()?.tokens;
      const liveTokens =
        typeof reported === "number" && reported > 0
          ? reported
          : event.context.contextMessages.reduce((sum, msg) => sum + estimateTokens(msg), 0);
      if (liveTokens < effectiveThreshold(model, budgets)) return undefined;

      const branch = ctx.sessionManager.getBranch();
      // A repeated boundary may already have been compacted on this branch.
      if (event.messageEntryId && branch.findLastIndex((e) => e.id === event.messageEntryId) < findLatestCompactionIndex(branch)) {
        return undefined;
      }
      const plan = buildCompactionPlan(branch, budgets.keepRecentTokens, liveTokens, model, event.context.contextEntries);
      if (!plan) return undefined;
      const result = await runCompaction(pi, ctx, plan, undefined, ctx.signal, "threshold", "turn_end", budgets);
      if (!result) return undefined;

      return {
        entries: [
          ...prior,
          {
            type: "compaction",
            summary: result.summary,
            firstKeptEntryId: result.firstKeptEntryId,
            details: result.details,
            usage: result.usage,
          },
        ],
      };
    });
  };
}

export default createSelfCompactExtension();
