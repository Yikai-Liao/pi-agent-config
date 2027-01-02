import { describe, expect, it } from "bun:test";
import steerContinuity from "../extensions/steer-continuity.ts";
import {
  SessionManager,
  buildSessionProjection,
  convertToLlm,
  type SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import {
  DEFAULT_THRESHOLD_TOKENS,
  SUFFIX_CLOSE_TAG,
  SUFFIX_OPEN_TAG,
  bracketContextSuffixMessages,
  buildCompactionPlan,
  collectCandidateSkills,
  createSelfCompactExtension,
  findLatestRemoteV2,
  formatSkillLedger,
  injectRemoteV2Blob,
  parseSkillTriage,
  resolveCompactionBudgets,
  stripThinkBlocks,
  type RemoteV2Details,
  type SkillLedgerItem,
} from "../extensions/compaction/index.ts";

function makeUsage(totalTokens: number, cacheRead = 0): Usage {
  const input = totalTokens > cacheRead ? totalTokens - cacheRead : 0;
  return {
    input,
    output: 32,
    cacheRead,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeAssistantText(model: Model<any>, text: string, totalTokens = 1000): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: makeUsage(totalTokens),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

const OPENAI_MODEL: Model<"openai-responses"> = {
  id: "gpt-6.2-sol",
  name: "GPT 6.2 Sol",
  api: "openai-responses",
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 400_000,
  maxTokens: 64_000,
};

const OTHER_PROXY_SAME_ID_MODEL: Model<"openai-responses"> = {
  ...OPENAI_MODEL,
  provider: "other-openai-proxy",
};

const COMPLETIONS_SAME_ID_MODEL: Model<"openai-completions"> = {
  ...OPENAI_MODEL,
  api: "openai-completions",
};

const ANTIGRAVITY_MODEL: Model<"google-interactions"> = {
  id: "gemini-4-carbon",
  name: "Gemini 4 Carbon",
  api: "google-interactions",
  provider: "google-ai-ultra",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 400_000,
  maxTokens: 65_536,
};

function makeSkillCmd(name: string, path: string, baseDir?: string): SlashCommandInfo {
  return {
    name: "skill:" + name,
    description: name + " description",
    source: "skill",
    sourceInfo: {
      path,
      source: "local",
      scope: "user",
      origin: "top-level",
      baseDir: baseDir ?? path.slice(0, path.lastIndexOf("/")),
    },
  };
}

describe("resolveCompactionBudgets (configurable thresholdTokens & keepRecentTokens)", () => {
  it("resolves defaults (250K / 8K), compaction & pi-self-compact sections, modelOverrides, strict integer env vars, and keepRecentTokens=0", () => {
    const savedThresh = process.env.PI_COMPACT_THRESHOLD_TOKENS;
    const savedKeep = process.env.PI_COMPACT_KEEP_RECENT_TOKENS;
    delete process.env.PI_COMPACT_THRESHOLD_TOKENS;
    delete process.env.PI_COMPACT_KEEP_RECENT_TOKENS;

    try {
      const def = resolveCompactionBudgets({}, {}, OPENAI_MODEL);
      expect(def.thresholdTokens).toBe(DEFAULT_THRESHOLD_TOKENS);
      expect(def.keepRecentTokens).toBe(8_000);
      expect(def.reserveTokens).toBe(16_384);
      expect(def.skillLedger).toBe(false);

      const fromCompactionModelOverride = resolveCompactionBudgets(
        {},
        {
          compaction: {
            thresholdTokens: 175_000,
            keepRecentTokens: 15_000,
            modelOverrides: {
              "openai/gpt-6.2-sol": { thresholdTokens: 220_000, keepRecentTokens: 12_000 },
            },
          },
        },
        OPENAI_MODEL,
      );
      expect(fromCompactionModelOverride.thresholdTokens).toBe(220_000);
      expect(fromCompactionModelOverride.keepRecentTokens).toBe(12_000);

      const fromExtZero = resolveCompactionBudgets(
        {},
        { "pi-self-compact": { thresholdTokens: 160_000, keepRecentTokens: 0 } },
        OPENAI_MODEL,
      );
      expect(fromExtZero.thresholdTokens).toBe(160_000);
      expect(fromExtZero.keepRecentTokens).toBe(0);

      process.env.PI_COMPACT_THRESHOLD_TOKENS = "200k";
      process.env.PI_COMPACT_KEEP_RECENT_TOKENS = "25_000";
      const malformedEnv = resolveCompactionBudgets(
        {},
        { "pi-self-compact": { thresholdTokens: 180_000, keepRecentTokens: 10_000 } },
        OPENAI_MODEL,
      );
      expect(malformedEnv.thresholdTokens).toBe(180_000);
      expect(malformedEnv.keepRecentTokens).toBe(10_000);

      process.env.PI_COMPACT_THRESHOLD_TOKENS = "150000";
      process.env.PI_COMPACT_KEEP_RECENT_TOKENS = "25000";
      const validEnv = resolveCompactionBudgets(
        {},
        { "pi-self-compact": { thresholdTokens: 180_000, keepRecentTokens: 10_000 } },
        OPENAI_MODEL,
      );
      expect(validEnv.thresholdTokens).toBe(150_000);
      expect(validEnv.keepRecentTokens).toBe(25_000);
    } finally {
      if (savedThresh === undefined) delete process.env.PI_COMPACT_THRESHOLD_TOKENS;
      else process.env.PI_COMPACT_THRESHOLD_TOKENS = savedThresh;
      if (savedKeep === undefined) delete process.env.PI_COMPACT_KEEP_RECENT_TOKENS;
      else process.env.PI_COMPACT_KEEP_RECENT_TOKENS = savedKeep;
    }
  });
});

describe("native reserves and opt-in", () => {
  it("matches Pi's exact model key, supports zero, and rejects invalid native settings", () => {
    const model = { provider: "proxy", id: "vendor/model" };
    const settings = {
      compaction: { reserveTokens: 123, modelOverrides: { "proxy/vendor/model": { reserveTokens: 0 } } },
      "pi-self-compact": { skillLedger: true, modelOverrides: { "proxy/vendor/model": { skillLedger: false } } },
    };
    expect(resolveCompactionBudgets({}, settings, model)).toMatchObject({ reserveTokens: 0, skillLedger: false });
    expect(resolveCompactionBudgets({}, settings, { ...model, provider: "PROXY" }))
      .toMatchObject({ reserveTokens: 123, skillLedger: true });
    expect(resolveCompactionBudgets({ skillLedger: true }, settings, model).skillLedger).toBe(true);
    expect(resolveCompactionBudgets({}, { "pi-self-compact": { skillLedger: "true" } }).skillLedger).toBe(false);
    settings.compaction.modelOverrides["proxy/vendor/model"].reserveTokens = -1;
    expect(() => resolveCompactionBudgets({}, settings, model)).toThrow(/reserveTokens/);
  });
});

describe("closed-set skill detection & 4-label triage parser", () => {
  const SKILLS: SlashCommandInfo[] = [
    makeSkillCmd("software-design-philosophy", "/opt/skills/software-design-philosophy/SKILL.md"),
    makeSkillCmd("cluster-ops", "/opt/skills/cluster-ops/SKILL.md"),
    makeSkillCmd("pdf-latex", "/opt/skills/pdf-latex/SKILL.md"),
    makeSkillCmd("top-single", "/opt/shared-skills/top-single.md", "/opt/shared-skills"),
    makeSkillCmd("other-single", "/opt/shared-skills/other-single.md", "/opt/shared-skills"),
    makeSkillCmd("untouched-skill", "/opt/skills/untouched-skill/SKILL.md"),
  ];

  it("ignores <available_skills> in system prompt, avoids false positives across shared parent dirs or filename prefixes, and prunes unloaded skills on /reload", () => {
    const sm = SessionManager.inMemory("/workspace");
    sm.appendMessage({
      role: "system",
      content:
        "<available_skills><skill><name>untouched-skill</name><location>/opt/skills/untouched-skill/SKILL.md</location></skill></available_skills>",
      timestamp: 1,
    } as any);
    sm.appendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: '<skill name="software-design-philosophy" location="/opt/skills/software-design-philosophy/SKILL.md">\nBody\n</skill>\n\nCheck /opt/shared-skills/top-single.md and /opt/shared-skills/other-single.md.bak',
        },
      ],
      timestamp: 2,
    });
    sm.appendMessage({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "c1|fc_1",
          name: "codemode",
          arguments: { code: 'const s = await t.skill("cluster-ops"); return s;' },
        },
      ],
      api: OPENAI_MODEL.api,
      provider: OPENAI_MODEL.provider,
      model: OPENAI_MODEL.id,
      usage: makeUsage(4000),
      stopReason: "toolUse",
      timestamp: 3,
    });
    sm.appendMessage({
      role: "toolResult",
      toolCallId: "c1|fc_1",
      toolName: "codemode",
      content: [{ type: "text", text: "ok" }],
      nestedCalls: {
        calls: [{ id: "nested", name: "read", status: "ok", arguments: { path: "/opt/skills/pdf-latex/references/guide.md" } }],
        complete: true,
      },
      isError: false,
      timestamp: 4,
    } as any);

    const proj = buildSessionProjection(sm.getBranch());
    const prior: SkillLedgerItem[] = [
      { name: "removed-after-reload", status: "ON_DEMAND", note: "old phase" },
      { name: "cluster-ops", status: "ON_DEMAND", note: "deploy after tests" },
    ];
    const detected = collectCandidateSkills(proj.entries, prior, SKILLS);
    expect(detected).toEqual(["cluster-ops", "software-design-philosophy", "pdf-latex"]);
    expect(detected.includes("other-single")).toBe(false);
    expect(detected.includes("untouched-skill")).toBe(false);
    expect(detected.includes("removed-after-reload")).toBe(false);

    // Embedded paths under unrelated parent directories MUST NOT falsely match
    const smEmbedded = SessionManager.inMemory("/workspace");
    smEmbedded.appendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: "Inspect /backup/opt/skills/untouched-skill/SKILL.md and /backup/opt/skills/untouched-skill/references/guide.md",
        },
      ],
      timestamp: 10,
    });
    expect(collectCandidateSkills(buildSessionProjection(smEmbedded.getBranch()).entries, [], SKILLS)).toEqual([]);
  });

  it("uses only explicit invocations and successful reads, not a shared package root, tool output or stale state", () => {
    const sm = SessionManager.inMemory("/workspace");
    const names = ["alpha", "beta", "gamma", "delta", "failed", "missing", "noise", "retired"];
    const skills = names.map((n) => makeSkillCmd(n, `/workspace/skills/${n}/SKILL.md`, "/workspace"));
    sm.appendMessage({ role: "user", content: "/skill:gamma please inspect /workspace/skills/noise/SKILL.md", timestamp: 1 });
    sm.appendMessage({ role: "user", content: '<skill name="noise" location="/workspace/skills/alpha/SKILL.md">\nwrong path\n</skill>', timestamp: 2 });
    sm.appendMessage({
      ...makeAssistantText(OPENAI_MODEL, ""), stopReason: "toolUse",
      content: [
        ...["alpha", "failed", "missing"].map((id) => ({
          type: "toolCall" as const, id, name: "read", arguments: { path: `skills/${id}/SKILL.md` },
        })),
        { type: "toolCall", id: "cm", name: "codemode", arguments: { code: 't.skill("noise")' } },
      ],
    });
    for (const id of ["failed", "alpha", "wrong-id"]) {
      sm.appendMessage({
        role: "toolResult", toolCallId: id, toolName: "read", isError: id === "failed", timestamp: 4,
        content: [{ type: "text", text: '/skill:noise /workspace/skills/noise/SKILL.md' }],
      });
    }
    sm.appendMessage({
      role: "toolResult", toolCallId: "cm", toolName: "codemode", isError: false, timestamp: 5,
      content: [{ type: "text", text: '<skill name="noise" location="/workspace/skills/noise/SKILL.md">\nbody\n</skill>' }],
      nestedCalls: {
        complete: false,
        calls: [
          { id: "a", status: "ok", name: "read", arguments: { path: "/workspace/skills/beta/SKILL.md" } },
          { id: "b", status: "error", name: "read", arguments: { path: "/workspace/skills/failed/SKILL.md" } },
          { id: "c", status: "unfinished", name: "read", arguments: { path: "/workspace/skills/missing/SKILL.md" } },
          { id: "d", status: "ok", name: "read", arguments: { path: "/workspace/skills/noise/SKILL.md.bak" } },
          { id: "e", status: "ok", name: "read", arguments: { path: "/workspace/README.md" } },
          { id: "f", status: "ok", name: "edit", arguments: { path: "/workspace/skills/noise/SKILL.md" } },
        ],
      },
    });
    const prior: SkillLedgerItem[] = [
      { name: "retired", status: "COMPLETED", note: "done" },
      { name: "noise", status: "IRRELEVANT", note: "unrelated" },
      { name: "delta", status: "ACTIVE", note: "ongoing" },
    ];
    expect(collectCandidateSkills(buildSessionProjection(sm.getBranch()).entries, prior, skills, "/workspace"))
      .toEqual(["delta", "gamma", "alpha", "beta"]);
  });

  it("parses 4-label triage, strips <think>, rejects hallucinated skills, and preserves ON_DEMAND across partial or malformed responses", () => {
    const candidates = ["software-design-philosophy", "cluster-ops", "pdf-latex"];
    const prior: SkillLedgerItem[] = [
      { name: "cluster-ops", status: "ON_DEMAND", note: "7-node rollout after local verification" },
    ];

    const raw = [
      "<think>",
      "cluster-ops: COMPLETED -- draft thought",
      "invented-skill: ACTIVE -- fake",
      "</think>",
      "- software-design-philosophy: ACTIVE -- module boundaries for compaction refactor",
      "- invented-skill: ACTIVE -- should be ignored",
      "- pdf-latex: IRRELEVANT -- checked earlier, unrelated",
    ].join("\n");

    const items = parseSkillTriage(raw, candidates, prior);
    expect(items).toEqual([
      {
        name: "software-design-philosophy",
        status: "ACTIVE",
        note: "module boundaries for compaction refactor",
      },
      {
        name: "cluster-ops",
        status: "ON_DEMAND",
        note: "7-node rollout after local verification",
      },
      {
        name: "pdf-latex",
        status: "IRRELEVANT",
        note: "checked earlier, unrelated",
      },
    ]);

    const malformed = parseSkillTriage("Unable to classify.", ["cluster-ops", "pdf-latex"], prior);
    expect(malformed).toEqual([
      { name: "cluster-ops", status: "ON_DEMAND", note: "7-node rollout after local verification" },
      { name: "pdf-latex", status: "ON_DEMAND", note: "touched before compaction" },
    ]);
    expect(stripThinkBlocks("visible<THINK>unclosed")).toBe("visible");
  });
});

describe("buildCompactionPlan, bracketContextSuffixMessages, injectRemoteV2Blob & strict provider/API isolation", () => {
  it("sends full 0..T window to Remote V2, preserves mid-turn assistant cut points, and brackets kept suffix statelessly", () => {
    const sm = SessionManager.inMemory("/workspace");
    sm.appendMessage({ role: "system", content: "System instructions", timestamp: 1 } as any);
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "Start long tool loop" }], timestamp: 2 });
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "c1|fc_1", name: "read", arguments: { path: "big.log" } }],
      api: OPENAI_MODEL.api,
      provider: OPENAI_MODEL.provider,
      model: OPENAI_MODEL.id,
      usage: makeUsage(15_000),
      stopReason: "toolUse",
      timestamp: 3,
    });
    const hugeToolText = "LONG_EVIDENCE_HEADER_" + "X".repeat(50_000) + "_LONG_EVIDENCE_TAIL";
    sm.appendMessage({
      role: "toolResult",
      toolCallId: "c1|fc_1",
      toolName: "read",
      content: [{ type: "text", text: hugeToolText }],
      isError: false,
      timestamp: 4,
    });

    const keptAssistantId = sm.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "c2|fc_2", name: "edit", arguments: { path: "app.ts", body: "Y".repeat(1200) } }],
      api: OPENAI_MODEL.api,
      provider: OPENAI_MODEL.provider,
      model: OPENAI_MODEL.id,
      usage: makeUsage(18_000),
      stopReason: "toolUse",
      timestamp: 5,
    });
    sm.appendMessage({
      role: "toolResult",
      toolCallId: "c2|fc_2",
      toolName: "edit",
      content: [{ type: "text", text: "Edited app.ts" }],
      isError: false,
      timestamp: 6,
    });
    sm.appendMessage({
      role: "user",
      content: [{ type: "text", text: "Also run tests" }],
      timestamp: 7,
    });
    sm.appendMessage(makeAssistantText(OPENAI_MODEL, "Tests green", 20_000));

    const plan = buildCompactionPlan(sm.getBranch(), 300, undefined, OPENAI_MODEL);
    expect(plan).toBeDefined();
    expect(plan!.firstKeptEntryId).toBe(keptAssistantId);
    expect(plan!.hasKeptSuffix).toBe(true);
    expect(JSON.stringify(plan!.fullMessages).includes(hugeToolText)).toBe(true);
    expect(JSON.stringify(plan!.fullMessages).includes("Tests green")).toBe(true);
    expect(JSON.stringify(plan!.evictedPrefixMessages).includes("Tests green")).toBe(false);

    const ledger = formatSkillLedger([{ name: "cluster-ops", status: "ON_DEMAND", note: "rollout phase" }]);
    const v2: RemoteV2Details = {
      kind: "openai-remote-v2",
      marker: "[OpenAI Remote V2 encrypted compaction cmp_1]",
      provider: OPENAI_MODEL.provider,
      api: OPENAI_MODEL.api,
      model: OPENAI_MODEL.id,
      id: "cmp_1",
      encryptedContent: "gAAAAAB_BLOB_1",
      trigger: "threshold",
      hasTaggedSuffix: true,
      skillLedger: ledger,
    };
    sm.appendCompaction(v2.marker + "\n\n" + ledger, keptAssistantId, 20_000, v2, true);
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "Post-compaction prompt" }], timestamp: 8 });

    const projVisible = buildSessionProjection(sm.getBranch()).messages.filter((m) => m.role !== "system");
    const bracketed = bracketContextSuffixMessages(projVisible, sm.getBranch(), OPENAI_MODEL)!;
    expect(bracketed).toBeDefined();
    expect(JSON.stringify(bracketed[1])).toContain(SUFFIX_OPEN_TAG);
    expect(JSON.stringify(bracketed[6])).toContain(SUFFIX_CLOSE_TAG);
    expect(JSON.stringify(bracketed[7])).toContain("Post-compaction prompt");

    const standalonePayload = {
      model: OPENAI_MODEL.id,
      input: [
        { role: "developer", content: "System instructions" },
        { role: "user", content: "<summary>" + v2.marker + "</summary>" },
        { type: "configuration_update", reasoning: { effort: "high" } },
        { role: "user", content: [{ type: "input_text", text: SUFFIX_CLOSE_TAG }] },
      ],
    };
    expect(injectRemoteV2Blob(standalonePayload, v2)?.input).toEqual([
      { role: "developer", content: "System instructions" },
      { type: "compaction", encrypted_content: "gAAAAAB_BLOB_1" },
      { role: "user", content: [{ type: "input_text", text: ledger }] },
      { role: "user", content: [{ type: "input_text", text: SUFFIX_OPEN_TAG }] },
      { type: "configuration_update", reasoning: { effort: "high" } },
      { role: "user", content: [{ type: "input_text", text: SUFFIX_CLOSE_TAG }] },
    ]);
  });

  it("preserves current and historical effort across marker replacement, even without a suffix", () => {
    const v2: RemoteV2Details = {
      kind: "openai-remote-v2", provider: OPENAI_MODEL.provider, api: OPENAI_MODEL.api,
      model: OPENAI_MODEL.id, marker: "[cmp_test]",
      encryptedContent: "blob", trigger: "threshold", hasTaggedSuffix: false,
    };
    const marker = { role: "user", content: v2.marker };
    const blob = { type: "compaction", encrypted_content: "blob" };
    const high = { type: "configuration_update", reasoning: { effort: "high" } };
    const medium = { type: "configuration_update", reasoning: { effort: "medium" } };
    const reply = { role: "assistant", content: "earlier reply" };
    const open = { role: "user", content: SUFFIX_OPEN_TAG };
    for (const tail of [[high], [medium, reply, high], [medium, open, reply, high]]) {
      const input = [marker, ...tail];
      const result = injectRemoteV2Blob({ input, model: v2.model }, { ...v2, hasTaggedSuffix: tail.includes(open) });
      expect(result?.input).toEqual([blob, ...tail]);
      expect(input[0]).toBe(marker);
    }
  });

  it("strictly isolates Remote V2 encrypted state across providers, APIs, and legacy missing-provider entries", () => {
    const sm = SessionManager.inMemory("/workspace");
    const u1 = sm.appendMessage({ role: "user", content: [{ type: "text", text: "Turn 1 " + "A".repeat(800) }], timestamp: 1 });
    sm.appendMessage(makeAssistantText(OPENAI_MODEL, "Ans 1", 10_000));
    const v2Details: RemoteV2Details = {
      kind: "openai-remote-v2",
      marker: "[OpenAI Remote V2 encrypted compaction cmp_iso]",
      provider: "openai",
      api: "openai-responses",
      model: "gpt-6.2-sol",
      encryptedContent: "gAAAAAB_PROVIDER_A",
      trigger: "threshold",
      hasTaggedSuffix: true,
    };
    sm.appendCompaction(v2Details.marker, u1, 10_000, v2Details, true);
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "Turn 2 " + "B".repeat(800) }], timestamp: 2 });
    sm.appendMessage(makeAssistantText(OPENAI_MODEL, "Ans 2", 12_000));

    const branch = sm.getBranch();
    expect(findLatestRemoteV2(branch, OPENAI_MODEL)?.encryptedContent).toBe("gAAAAAB_PROVIDER_A");
    expect(findLatestRemoteV2(branch, OTHER_PROXY_SAME_ID_MODEL)).toBeUndefined();
    expect(findLatestRemoteV2(branch, COMPLETIONS_SAME_ID_MODEL)).toBeUndefined();
    expect(findLatestRemoteV2(branch, undefined)).toBeUndefined();

    const smLegacy = SessionManager.inMemory("/workspace");
    const lu = smLegacy.appendMessage({ role: "user", content: [{ type: "text", text: "Legacy" }], timestamp: 1 });
    smLegacy.appendCompaction("[OpenAI Remote V2 encrypted compaction cmp_v010]", lu, 5_000, {
      kind: "openai-remote-v2",
      marker: "[OpenAI Remote V2 encrypted compaction cmp_v010]",
      model: "gpt-6.2-sol",
      encryptedContent: "gAAAAAB_LEGACY",
      trigger: "threshold",
      hasTaggedSuffix: false,
    }, true);
    expect(findLatestRemoteV2(smLegacy.getBranch(), OTHER_PROXY_SAME_ID_MODEL)).toBeUndefined();
  });
});

describe("createSelfCompactExtension (multi-cliff ON_DEMAND persistence, /reload pruning, stateless suffix balance & manual /compact)", () => {
  function buildHarness(
    initialModel: Model<any>,
    options: Parameters<typeof createSelfCompactExtension>[0],
    initialSkills: SlashCommandInfo[],
    streamHandler: (messages: any[], opts: any, activeModel: Model<any>) => Promise<AssistantMessage>,
  ) {
    const sm = SessionManager.inMemory("/workspace");
    sm.appendMessage({ role: "system", content: "System prompt", timestamp: 1 } as any);
    const handlers = new Map<string, Function>();
    const usageRecords: any[] = [];
    let settingsObj: any = {
      compaction: { enabled: true, keepRecentTokens: 150, reserveTokens: 16_384 },
    };
    let skillsList = [...initialSkills];
    let registryReads = 0;

    const ext = createSelfCompactExtension(options);
    const pi: any = {
      on(event: string, fn: Function) {
        handlers.set(event, fn);
        return () => {};
      },
      getSettings: () => settingsObj,
      getCommands: () => { registryReads++; return skillsList; },
      appendUsage: (rec: any) => {
        usageRecords.push(rec);
        sm.appendUsage(rec.kind, rec.provider, rec.model, rec.usage, rec.note);
      },
    };
    ext(pi);

    let liveTokens = 10_000;
    const ctx: any = {
      model: initialModel,
      thinkingLevel: "high",
      signal: undefined,
      sessionManager: sm,
      getContextUsage: () => ({ tokens: liveTokens, contextWindow: ctx.model.contextWindow, percent: 10 }),
      modelRegistry: {
        streamSimple(m: any, context: { messages: any[] }, opts: any) {
          return {
            result: () => streamHandler(context.messages, opts, m),
          };
        },
      },
    };

    const commitDrafts = (drafts: any[] | undefined) => {
      for (const d of drafts ?? []) {
        if (d.type === "compaction") {
          sm.appendCompaction(d.summary, d.firstKeptEntryId, liveTokens, d.details, true, d.usage);
        }
      }
    };

    const buildProviderRequest = () => {
      const visible = buildSessionProjection(sm.getBranch()).messages.filter((m) => m.role !== "system");
      const afterContext = handlers.get("context")!({ type: "context", messages: visible }, ctx)?.messages ?? visible;
      const llm = convertToLlm(afterContext);
      const payload = {
        model: ctx.model.id,
        input: [
          { role: "developer", content: "System prompt" },
          ...llm.map((m) => ({
            role: m.role === "user" ? "user" : m.role,
            content:
              typeof m.content === "string"
                ? m.content
                : Array.isArray(m.content) && m.content.length === 1 && m.content[0]?.type === "text"
                  ? [{ type: "input_text", text: m.content[0].text }]
                  : JSON.stringify(m.content),
          })),
        ],
      };
      return handlers.get("before_provider_request")!({ type: "before_provider_request", payload }, ctx) ?? payload;
    };

    const runTurn = async (userText: string, toolPath: string | null, reportedTokens: number) => {
      liveTokens = reportedTokens;
      const m = ctx.model;
      sm.appendMessage({
        role: "user",
        content: [{ type: "text", text: userText }],
        timestamp: Date.now(),
      });
      let assistantMsg: AssistantMessage;
      const toolResults: any[] = [];
      if (toolPath) {
        assistantMsg = {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc|fc_1", name: "read", arguments: { path: toolPath } }],
          api: m.api,
          provider: m.provider,
          model: m.id,
          usage: makeUsage(reportedTokens),
          stopReason: "toolUse",
          timestamp: Date.now(),
        };
        sm.appendMessage(assistantMsg);
        const tr = {
          role: "toolResult",
          toolCallId: "tc|fc_1",
          toolName: "read",
          content: [{ type: "text", text: "Content of " + toolPath + " " + "B".repeat(500) }],
          isError: false,
          timestamp: Date.now(),
        };
        sm.appendMessage(tr as any);
        toolResults.push(tr);
      } else {
        assistantMsg = makeAssistantText(m, "Reply " + "A".repeat(500), reportedTokens);
        sm.appendMessage(assistantMsg);
      }
      const proj = buildSessionProjection(sm.getBranch());
      const res = await handlers.get("turn_end")!(
        {
          type: "turn_end",
          outcome: "completed",
          turnIndex: 0,
          message: assistantMsg,
          toolResults,
          context: {
            contextEntries: proj.entries,
            contextMessages: proj.messages,
            llmMessages: convertToLlm(proj.messages),
            pendingMessages: [],
            canContinue: true,
          },
        },
        ctx,
      );
      commitDrafts(res?.entries);
      return res;
    };

    return {
      sm,
      handlers,
      ctx,
      usageRecords,
      get registryReads() { return registryReads; },
      runTurn,
      buildProviderRequest,
      setSettings: (next: any) => {
        settingsObj = next;
      },
      setSkills: (next: SlashCommandInfo[]) => {
        skillsList = next;
      },
      setModel: (next: Model<any>) => {
        ctx.model = next;
      },
    };
  }

  it("replays existing ledgers but creates no new ledger or triage by default, even for a successful read", async () => {
    const path = "/opt/skills/real/SKILL.md";
    const skills: SkillLedgerItem[] = [{ name: "real", status: "ACTIVE", note: "old instructions" }];
    const old = {
      kind: "openai-remote-v2", marker: "[old v2]", provider: OPENAI_MODEL.provider,
      api: OPENAI_MODEL.api, model: OPENAI_MODEL.id, encryptedContent: "OLD_BLOB", trigger: "manual",
      hasTaggedSuffix: false, skillLedger: formatSkillLedger(skills), skills,
    };
    const requests: any[] = [];
    const h = buildHarness(OPENAI_MODEL, { thresholdTokens: 50_000, keepRecentTokens: 150 }, [makeSkillCmd("real", path)], async (_, opts) => {
      requests.push(opts.onPayload({ model: OPENAI_MODEL.id, input: [{ role: "user", content: old.marker }] }));
      opts.onProviderStreamEvent({ type: "response.output_item.done", item: { type: "compaction", encrypted_content: "NEW_BLOB" } });
      return makeAssistantText(OPENAI_MODEL, "");
    });
    h.sm.appendCompaction(`${old.marker}\n\n${old.skillLedger}`, null, 60_000, old, true);
    expect(JSON.stringify(h.buildProviderRequest())).toContain("old instructions");
    await h.runTurn("Earlier work " + "U".repeat(2000), null, 35_000);
    const hit = await h.runTurn("/skill:real inspect", path, 55_000);
    expect(h.registryReads).toBe(0);
    expect(h.usageRecords).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(requests[0].input).toEqual([{ type: "compaction", encrypted_content: "OLD_BLOB" }, { type: "compaction_trigger" }]);
    expect(hit.entries[0].details).not.toHaveProperty("skills");
    expect(hit.entries[0].details).not.toHaveProperty("skillLedger");
    expect(hit.entries[0].summary).not.toContain("skill_ledger");
    const next = JSON.stringify(h.buildProviderRequest());
    expect(next).toContain("NEW_BLOB");
    expect(next).not.toContain("skill_ledger");
  });

  it("keeps notice origin and hides UI-only reports in both full and fallback requests", () => {
    const h = buildHarness(OPENAI_MODEL, { keepRecentTokens: 0 }, [], async () => {
      throw new Error("offline projection only");
    });
    h.sm.appendCustomMessageEntry("subagent-notify", "done", true);
    h.sm.appendCustomMessageEntry("subagent-slash-text-result", "hidden", true, { viewOnly: true });
    h.sm.appendCustomMessageEntry("subagent_control_notice", [{ type: "text", text: "stop" }], true);
    h.sm.appendCustomMessageEntry("other", "untouched", false);
    const plan = buildCompactionPlan(h.sm.getBranch(), 0)!;
    for (const msgs of [plan.fullMessages, plan.evictedPrefixMessages]) {
      const users = msgs.filter((m) => m.role === "user");
      expect(users).toHaveLength(3);
      const texts = users.map((m) => typeof m.content === "string" ? m.content :
        m.content.map((part) => part.type === "text" ? part.text : "").join(""));
      expect(texts[0]).toBe('<pi_subagents_notice type="subagent-notify" origin="automated message from the pi-subagents extension, not typed by the user">\ndone\n</pi_subagents_notice>');
      expect(texts[1]).toContain('type="subagent_control_notice"');
      expect(texts[1]).toEndWith("\nstop\n</pi_subagents_notice>");
      expect(texts[2]).toBe("untouched");
    }
  });

  it("projects delivered steers and sticky headers for V2 without moving system updates on ordinary turns", async () => {
    for (const delivered of [false, true]) {
      const requests: any[] = [];
      const h = buildHarness(OPENAI_MODEL, { thresholdTokens: 50_000, keepRecentTokens: 0 }, [], async (messages, opts) => {
        requests.push({ messages, headers: opts.transformHeaders({ session_id: "override" }) });
        opts.onProviderStreamEvent({ type: "response.output_item.done", item: { type: "compaction", encrypted_content: "V2" } });
        return makeAssistantText(OPENAI_MODEL, "");
      });
      const hooks = new Map<string, Function>();
      steerContinuity({
        on: (name: string, fn: Function) => hooks.set(name, fn),
        appendEntry: (type: string, data: unknown) => h.sm.appendCustomEntry(type, data),
      } as any);
      const user = { role: "user" as const, content: "keep the baseline", timestamp: 2 };
      if (delivered) hooks.get("input")!({ source: "rpc", text: user.content, streamingBehavior: "steer" });
      hooks.get("message_start")!({ message: user });
      h.sm.appendMessage(user);
      h.sm.appendMessage({ role: "system", content: "updated", timestamp: 3 });
      const expected = hooks.get("context")!({ messages: [user] })?.messages[0] ?? user;
      await h.runTurn("continue", null, 60_000);
      expect(requests).toHaveLength(1);
      const { messages, headers } = requests[0];
      expect(headers).toEqual({ session_id: "override", conversation_id: h.sm.getSessionId() });
      expect(messages[1]).toEqual(expected);
      expect(messages[0].content).toBe(delivered ? "System prompt\n\nupdated" : "System prompt");
      expect(messages[2].role).toBe(delivered ? "user" : "system");
      expect(user.content).toBe("keep the baseline");
    }
  });

  it("uses the model reserve at turn_end, keeps prior drafts in order and skips an existing compaction", async () => {
    const model = { ...OPENAI_MODEL, contextWindow: 272_000 };
    const calls: any[] = [];
    const h = buildHarness(model, { thresholdTokens: 272_000, keepRecentTokens: 0 }, [], async (messages, opts) => {
      calls.push(messages);
      opts.onProviderStreamEvent({ type: "response.output_item.done", item: { type: "compaction", encrypted_content: "BLOB" } });
      return makeAssistantText(model, "");
    });
    h.setSettings({ compaction: { reserveTokens: 2000, modelOverrides: { "openai/gpt-6.2-sol": { reserveTokens: 16_384 } } } });
    expect(await h.runTurn("user text", null, 255_615)).toBeUndefined();
    h.ctx.getContextUsage = () => ({ tokens: 255_616 });
    const prior = [
      { type: "custom", customType: "one", data: {} },
      { type: "custom_message", customType: "two", content: "preview text", display: false },
    ];
    const preview = SessionManager.inMemory("/workspace", undefined, [h.sm.getHeader()!, ...h.sm.getBranch()]);
    preview.appendCustomMessageEntry("two", "preview text", false);
    const projection = buildSessionProjection(preview.getBranch());
    const event = {
      outcome: "completed", entries: prior, continue: true, messageEntryId: h.sm.getLeafId(),
      context: { contextEntries: projection.entries, contextMessages: projection.messages },
    };
    const turn = h.handlers.get("turn_end")!;
    const result = await turn(event, h.ctx);
    expect(result.entries.slice(0, 2)).toEqual(prior);
    expect(result).not.toHaveProperty("continue");
    expect(result.entries[2].type).toBe("compaction");
    expect(result.entries[2].details.metrics).toEqual({
      projectionVersion: 2, hook: "turn_end", thresholdTokens: 272_000, effectiveThresholdTokens: 255_616,
      reserveTokens: 16_384, keepRecentTokens: 0, keptTokensEstimate: 0, elapsedMs: expect.any(Number),
    });
    expect(JSON.stringify(calls[0])).toContain("preview text");
    expect(await turn({ ...event, entries: result.entries }, h.ctx)).toBeUndefined();
    h.sm.appendCompaction("already compacted", null, 255_616);
    expect(await turn(event, h.ctx)).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(prior).toHaveLength(2);
  });

  it("falls back once when the proxy rejects V2, without classification, extra usage or error text in metrics", async () => {
    const calls: string[] = [];
    const h = buildHarness(OPENAI_MODEL, { thresholdTokens: 100, keepRecentTokens: 0 }, [], async (_, opts) => {
      calls.push(opts.toolChoice ?? "v2");
      if (!opts.toolChoice) throw new Error("private proxy diagnostic");
      return makeAssistantText(OPENAI_MODEL, "saved checkpoint");
    });
    const result = await h.runTurn("private message", null, 120);
    expect(calls).toEqual(["v2", "none"]);
    expect(h.usageRecords).toEqual([]);
    expect(result.entries[0].summary).toBe("saved checkpoint");
    expect(result.entries[0].details.kind).toBe("warm-prefix-summary");
    expect(JSON.stringify(result.entries[0].details)).not.toContain("private");
  });

  it("records the actual zero-tail overflow retry and captured native reserve on fallback", async () => {
    const h = buildHarness(ANTIGRAVITY_MODEL, { keepRecentTokens: 8_000 }, [], async () => makeAssistantText(ANTIGRAVITY_MODEL, "checkpoint"));
    await h.runTurn("short", null, 10_000);
    const result = await h.handlers.get("session_before_compact")!({
      preparation: { tokensBefore: 400_001, settings: { reserveTokens: 30_000 } },
      branchEntries: h.sm.getBranch(), reason: "overflow", signal: new AbortController().signal,
    }, h.ctx);
    expect(result.compaction.details).toMatchObject({
      kind: "warm-prefix-summary", trigger: "overflow",
      metrics: { hook: "session_before_compact", reserveTokens: 30_000, keepRecentTokens: 0, keptTokensEstimate: 0 },
    });
    expect(result.compaction.summary).toBe("checkpoint");
    expect(h.registryReads).toBe(0);
  });

  it("skips skill triage (0 extra calls) when no skills were touched, honors compaction.thresholdTokens, and does NOT inflate reported tokens", async () => {
    const calls: string[] = [];
    const h = buildHarness(OPENAI_MODEL, { skillLedger: true }, [
      makeSkillCmd("cluster-ops", "/opt/skills/cluster-ops/SKILL.md"),
    ], async (_messages, opts) => {
      calls.push(opts?.toolChoice === "none" ? "triage" : "remote-v2");
      opts.onProviderStreamEvent({
        type: "response.output_item.done",
        item: { type: "compaction", id: "cmp_fast", encrypted_content: "gAAAAAB_FAST" },
      });
      return makeAssistantText(OPENAI_MODEL, "", 165_000);
    });

    h.setSettings({
      compaction: {
        enabled: true,
        reserveTokens: 16_384,
        thresholdTokens: 160_000,
        keepRecentTokens: 150,
      },
    });

    const early = await h.runTurn("Z".repeat(900_000), null, 140_000);
    expect(early).toBeUndefined();
    expect(calls).toEqual([]);

    const hit = await h.runTurn("Cross ceiling cleanly", null, 165_000);
    expect(calls).toEqual(["remote-v2"]);
    expect(hit?.entries?.length).toBe(1);
    expect(hit.entries[0].type).toBe("compaction");
  });

  it("carries ON_DEMAND skills across Cliff 1 -> Cliff 2, prunes disabled skills on /reload (Cliff 3), and projects 1-to-1 balanced suffix tags without session tree pollution", async () => {
    const triagePrompts: string[] = [];
    let cliff = 0;
    const allSkills = [
      makeSkillCmd("software-design-philosophy", "/opt/skills/software-design-philosophy/SKILL.md"),
      makeSkillCmd("cluster-ops", "/opt/skills/cluster-ops/SKILL.md"),
      makeSkillCmd("pdf-latex", "/opt/skills/pdf-latex/SKILL.md"),
    ];

    const h = buildHarness(OPENAI_MODEL, {}, allSkills, async (messages, opts) => {
      if (opts?.toolChoice === "none") {
        const prompt = JSON.stringify(messages[messages.length - 1]);
        triagePrompts.push(prompt);
        if (triagePrompts.length === 1) {
          return makeAssistantText(
            OPENAI_MODEL,
            [
              "software-design-philosophy: ACTIVE -- module boundary refactor",
              "cluster-ops: ON_DEMAND -- multi-node rollout after unit tests pass",
              "pdf-latex: IRRELEVANT -- checked and unrelated",
            ].join("\n"),
            100_000,
          );
        }
        return makeAssistantText(
          OPENAI_MODEL,
          [
            "software-design-philosophy: COMPLETED -- refactor verified",
            "cluster-ops: ON_DEMAND -- wait until Phase 3 rollout",
            "pdf-latex: IRRELEVANT -- unrelated",
          ].join("\n"),
          100_000,
        );
      }
      cliff += 1;
      opts.onProviderStreamEvent({
        type: "response.output_item.done",
        item: { type: "compaction", id: "cmp_c" + cliff, encrypted_content: "gAAAAAB_C" + cliff },
      });
      return makeAssistantText(OPENAI_MODEL, "", 100_000);
    });

    h.setSettings({
      compaction: { enabled: true, reserveTokens: 16_384 },
      "pi-self-compact": { thresholdTokens: 100_000, keepRecentTokens: 250, skillLedger: true },
    });

    await h.runTurn(
      '<skill name="software-design-philosophy" location="/opt/skills/software-design-philosophy/SKILL.md">\nBody ' + "S".repeat(1200) + "\n</skill>",
      "/opt/skills/cluster-ops/SKILL.md",
      60_000,
    );
    await h.runTurn("Intermediate work " + "M".repeat(1200), "/workspace/src/a.ts", 85_000);
    const c1 = await h.runTurn("Inspect pdf-latex", "/opt/skills/pdf-latex/SKILL.md", 105_000);
    expect(c1).toBeDefined();
    expect(triagePrompts.length).toBe(1);

    await h.runTurn("Write unit tests " + "W".repeat(400), "/workspace/src/index.ts", 82_000);
    await h.runTurn("Run suite", "/workspace/tests/self-compact.test.ts", 108_000);
    expect(triagePrompts.length).toBe(2);
    expect(triagePrompts[1]).toContain("cluster-ops (previous: ON_DEMAND -- multi-node rollout after unit tests pass)");
    expect(triagePrompts[1]).not.toContain("pdf-latex");

    const req2 = h.buildProviderRequest();
    expect(req2.input[1]).toEqual({ type: "compaction", encrypted_content: "gAAAAAB_C2" });
    expect(JSON.stringify(req2.input[2])).toContain("cluster-ops: ON_DEMAND -- wait until Phase 3 rollout");
    expect(req2.input.filter((x: any) => JSON.stringify(x).includes(SUFFIX_OPEN_TAG)).length).toBe(1);
    expect(req2.input.filter((x: any) => JSON.stringify(x).includes(SUFFIX_CLOSE_TAG)).length).toBe(1);

    h.setModel(OTHER_PROXY_SAME_ID_MODEL);
    const crossReq = h.buildProviderRequest();
    expect(crossReq.input.filter((x: any) => JSON.stringify(x).includes(SUFFIX_OPEN_TAG)).length).toBe(0);
    expect(crossReq.input.filter((x: any) => JSON.stringify(x).includes(SUFFIX_CLOSE_TAG)).length).toBe(0);
    h.setModel(OPENAI_MODEL);

    h.setSkills([makeSkillCmd("software-design-philosophy", "/opt/skills/software-design-philosophy/SKILL.md")]);
    await h.runTurn("Post-reload work " + "P".repeat(1200), "/workspace/src/b.ts", 85_000);
    await h.runTurn("Trigger Cliff 3", "/opt/skills/software-design-philosophy/SKILL.md", 106_000);
    expect(triagePrompts.length).toBe(3);
    expect(triagePrompts[2]).toContain("software-design-philosophy");
    expect(triagePrompts[2]).not.toContain("previous: COMPLETED");
    expect(triagePrompts[2]).not.toContain("cluster-ops");
  });

  it("handles repeated manual /compact, manual keepRecentTokens=0 (self-ID sentinel, not empty string), and manual /compact <customInstructions>", async () => {
    const seenPrompts: string[] = [];
    let manualSeq = 0;
    const h = buildHarness(
      OPENAI_MODEL,
      {},
      [makeSkillCmd("cluster-ops", "/opt/skills/cluster-ops/SKILL.md")],
      async (messages, opts, activeModel) => {
        if (opts?.toolChoice === "none") {
          const last = JSON.stringify(messages[messages.length - 1]);
          seenPrompts.push(last);
          if (last.includes("Skills to classify:")) {
            return makeAssistantText(activeModel, "cluster-ops: ON_DEMAND -- rollout after review", 30_000);
          }
          return makeAssistantText(activeModel, "Custom focused checkpoint summary.", 35_000);
        }
        manualSeq += 1;
        opts.onProviderStreamEvent({
          type: "response.output_item.done",
          item: { type: "compaction", id: "cmp_m" + manualSeq, encrypted_content: "gAAAAAB_M" + manualSeq },
        });
        return makeAssistantText(activeModel, "", 30_000);
      },
    );

    h.setSettings({
      compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 200 },
    });

    await h.runTurn("Turn 1 " + "C".repeat(1200), "/opt/skills/cluster-ops/SKILL.md", 15_000);
    await h.runTurn("Turn 2 " + "D".repeat(1200), null, 22_000);
    await h.runTurn("Turn 3 " + "E".repeat(600), null, 30_000);

    const branch1 = h.sm.getBranch();
    const sbc1 = await h.handlers.get("session_before_compact")!(
      {
        type: "session_before_compact",
        preparation: { firstKeptEntryId: branch1[1]!.id, tokensBefore: 30_000, settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 5_000 } },
        branchEntries: branch1,
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      },
      h.ctx,
    );
    expect(sbc1?.compaction?.details?.kind).toBe("openai-remote-v2");
    h.sm.appendCompaction(
      sbc1.compaction.summary,
      sbc1.compaction.firstKeptEntryId,
      sbc1.compaction.tokensBefore,
      sbc1.compaction.details,
      true,
      sbc1.compaction.usage,
    );

    const cancelRepeat = await h.handlers.get("session_before_compact")!(
      {
        type: "session_before_compact",
        preparation: { firstKeptEntryId: branch1[1]!.id, tokensBefore: 10_000, settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 200 } },
        branchEntries: h.sm.getBranch(),
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      },
      h.ctx,
    );
    expect(cancelRepeat).toEqual({ cancel: true });

    await h.runTurn("Turn 4 " + "F".repeat(1200), null, 32_000);
    const sbc2 = await h.handlers.get("session_before_compact")!(
      {
        type: "session_before_compact",
        preparation: { firstKeptEntryId: branch1[1]!.id, tokensBefore: 32_000, settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 200 } },
        branchEntries: h.sm.getBranch(),
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      },
      h.ctx,
    );
    expect(sbc2?.compaction?.details?.kind).toBe("openai-remote-v2");
    h.sm.appendCompaction(
      sbc2.compaction.summary,
      sbc2.compaction.firstKeptEntryId,
      sbc2.compaction.tokensBefore,
      sbc2.compaction.details,
      true,
      sbc2.compaction.usage,
    );
    const reqAfter2 = h.buildProviderRequest();
    expect(reqAfter2.input.filter((x: any) => JSON.stringify(x).includes(SUFFIX_OPEN_TAG)).length).toBe(1);
    expect(reqAfter2.input.filter((x: any) => JSON.stringify(x).includes(SUFFIX_CLOSE_TAG)).length).toBe(1);

    await h.runTurn("Turn 5 " + "G".repeat(1200), null, 34_000);
    const sbcCustom = await h.handlers.get("session_before_compact")!(
      {
        type: "session_before_compact",
        preparation: { firstKeptEntryId: branch1[1]!.id, tokensBefore: 34_000, settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 200 } },
        branchEntries: h.sm.getBranch(),
        customInstructions: "Focus strictly on deployment ports",
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      },
      h.ctx,
    );
    expect(sbcCustom?.compaction?.details?.kind).toBe("warm-prefix-summary");
    expect(sbcCustom.compaction.details.metrics).toMatchObject({ hook: "session_before_compact", keepRecentTokens: 200 });
    expect(sbcCustom.compaction.details).not.toHaveProperty("skills");
    expect(seenPrompts).toHaveLength(1);
    expect(h.registryReads).toBe(0);
    expect(seenPrompts.some((p) => p.includes("Additional focus: Focus strictly on deployment ports"))).toBe(true);

    h.setSettings({
      compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 0 },
    });
    await h.runTurn("Turn 6 " + "H".repeat(800), null, 35_000);
    const sbcZero = await h.handlers.get("session_before_compact")!(
      {
        type: "session_before_compact",
        preparation: { firstKeptEntryId: branch1[1]!.id, tokensBefore: 35_000, settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 0 } },
        branchEntries: h.sm.getBranch(),
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      },
      h.ctx,
    );
    expect(sbcZero?.compaction?.firstKeptEntryId).toBeNull();
    const zeroCmpId = h.sm.appendCompaction(
      sbcZero.compaction.summary,
      sbcZero.compaction.firstKeptEntryId,
      sbcZero.compaction.tokensBefore,
      sbcZero.compaction.details,
      true,
      sbcZero.compaction.usage,
    );
    expect((h.sm.getEntry(zeroCmpId) as any).firstKeptEntryId).toBe(zeroCmpId);
    const reqZero = h.buildProviderRequest();
    expect(reqZero.input.filter((x: any) => JSON.stringify(x).includes(SUFFIX_OPEN_TAG)).length).toBe(0);
    expect(reqZero.input.filter((x: any) => JSON.stringify(x).includes(SUFFIX_CLOSE_TAG)).length).toBe(0);
  });
});
