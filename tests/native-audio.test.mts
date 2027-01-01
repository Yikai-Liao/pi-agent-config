import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { audioSession, configure, defaults, encodeClip, references } from "../extensions/audio/core.ts";

const mediaAvailable = ["ffmpeg", "ffprobe"].every(cmd => spawnSync(cmd, ["-version"]).status === 0);

function fixture() {
  const handlers: Record<string, Function> = {};
  const notifications: string[] = [];
  const model = { provider: "openai-codex", api: "openai-codex-responses", id: "gpt-6.3-astra",
    baseUrl: "https://chatgpt.com/backend-api" };
  const ctx = {
    cwd: process.cwd(), model, hasUI: true, isIdle: () => true, waitForIdle: async () => {},
    modelRegistry: {
      getProvider: () => model, isUsingOAuth: () => true,
      getProviderAuthStatus: () => ({ configured: true }),
    },
    ui: { notify: (text: string) => notifications.push(text) },
  };
  const read = audioSession({
    on: (event: string, handler: Function) => { handlers[event] = handler; },
    registerCommand: (name: string, command: any) => { handlers[name] = command.handler; },
  } as any);
  return { handlers, ctx, read, notifications };
}

test("only explicit media references are expanded, quoted paths work", () => {
  assert.deepEqual(references('@"a b.flac" @demo.wav listen'), { paths: ["a b.flac", "demo.wav"], question: "listen" });
  assert.deepEqual(references("x@demo.wav @foo.ts song.wav `@song.wav`").paths, []);
  assert.deepEqual(configure(defaults, "direct speech 15"), { mode: "direct", speech: true, duration: 15 });
  for (const arg of ["--send demo.wav", "61", "0", "-1", "NaN"]) assert.throws(() => configure(defaults, arg));
});

test("off, unsupported routes, and extension-generated input never attach audio", async () => {
  const { handlers, ctx, read } = fixture();
  ctx.model.baseUrl = "https://proxy.invalid";
  await assert.rejects(read(ctx as any, "missing.wav"), /转发/);
  await handlers.audio("off", ctx);
  await assert.rejects(read(ctx as any, "missing.wav"), /关闭/);
  await handlers.audio("auto", ctx);
  assert.equal(await handlers.input({ source: "extension", text: "@missing.wav" }, ctx), undefined);
});

test("FFmpeg encodes bounded music and speech; bytes only accompany the matching request", {
  skip: !mediaAvailable,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-audio-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "music sample.wav");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "aevalsrc=0.2*sin(2*PI*261.63*t)|0.2*sin(2*PI*392*t):s=44100:d=4",
    "-metadata", "title=PRIVATE_TITLE", file]);
  for (const [speech, rate, channels, bitrate] of [[false, 48000, 2, 192000], [true, 24000, 1, 48000]] as const) {
    const bytes = await encodeClip({ path: file, speech, start: 1, duration: 2 }, root);
    assert.ok(!bytes.includes("PRIVATE_TITLE"));
    assert.ok(Math.abs(bytes.length - bitrate * 2 / 8) < (speech ? 2000 : 8000));
    const pcm = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-f", "s16le", "pipe:1"], { input: bytes });
    assert.ok(Math.abs(pcm.length / (2 * channels * rate) - 2) < 0.1);
    const probe = execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", "pipe:0"], { input: bytes });
    const [stream] = JSON.parse(probe.toString()).streams;
    assert.deepEqual([stream.codec_name, Number(stream.sample_rate), stream.channels],
      [speech ? "mp3" : "opus", rate, channels]);
  }
  for (const start of [99, -1, NaN]) {
    await assert.rejects(encodeClip({ path: file, speech: false, start, duration: 2 }, root));
  }

  const { handlers, ctx, read } = fixture();
  const hook = (payload: any) => handlers.before_provider_request({ payload }, ctx);
  const output = await read(ctx as any, file, "", 1, 2);
  const payload = { model: ctx.model.id, input: [{ type: "function_call_output", output }] };
  assert.equal(hook({ ...payload, input: [] }), undefined);
  assert.doesNotMatch(JSON.stringify(payload), /base64|PRIVATE_TITLE/);
  const sent = hook(payload);
  assert.equal(sent.input[0], payload.input[0]);
  assert.equal(sent.input[1].role, "user");
  assert.match(sent.input[1].content[1].audio_url, /^data:audio\/ogg;base64,/);
  assert.equal(hook(sent), undefined);
  handlers.message_end({ message: { role: "assistant", stopReason: "toolUse" } });
  assert.equal(hook(payload), undefined);

  const result = await handlers.input({ source: "rpc", text: `@"${file}" listen` }, ctx);
  const prompt = { model: ctx.model.id, input: [{ role: "user", content: [{ type: "input_text", text: result.text }] }] };
  assert.doesNotMatch(result.text, /base64/);
  assert.equal(hook(prompt).input[0].content[1].type, "input_audio");
  handlers.agent_settled();
  assert.equal(hook(prompt), undefined);
});

test("auto sends only the clip and question to Codex; direct refuses unsupported models", {
  skip: !mediaAvailable,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-audio-isolated-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "preview.wav");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", file]);
  const { handlers, ctx, read } = fixture();
  const codex = { ...ctx.model };
  Object.assign(ctx.model, { provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" });
  Object.assign(ctx.modelRegistry, { getProvider: (id: string) => id === "openai" ? ctx.model : codex });
  Object.assign(ctx.modelRegistry, {
    find: () => codex,
    async complete(model: any, context: any, options: any) {
      assert.equal(model, codex);
      assert.equal(context.messages.length, 1);
      assert.equal(context.tools, undefined);
      const text = context.messages[0].content;
      assert.match(text, /identify/);
      assert.doesNotMatch(text, /preview.wav|base64/);
      const payload = { model: model.id, input: [{ role: "user", content: [{ type: "input_text", text }] }] };
      assert.throws(() => options.onPayload(payload, { ...model, baseUrl: "https://proxy.invalid" }));
      assert.throws(() => options.onPayload({}, model));
      const sent = options.onPayload(payload, model);
      assert.match(sent.input[0].content[1].audio_url, /^data:audio\/ogg;base64,/);
      return {
        content: [{ type: "text", text: "440Hz" }], stopReason: "stop",
        usage: { input: 90, cacheRead: 10, cacheWrite: 0, output: 8 },
      };
    },
  });
  await handlers.audio("direct", ctx);
  await assert.rejects(read(ctx as any, file), /不支持/);
  await handlers.audio("auto", ctx);
  const answer = await read(ctx as any, file, "identify");
  assert.equal(ctx.model.provider, "openai");
  assert.match(answer, /440Hz/);
  assert.match(answer, /输入 100 · 输出 8 tokens/);
  assert.doesNotMatch(answer, /base64|preview.wav/);
});
