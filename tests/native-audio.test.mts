import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import register, { encodeClip, parseAudio } from "../extensions/native-audio.ts";

const mediaAvailable = ["ffmpeg", "ffprobe"].every(cmd => spawnSync(cmd, ["-version"]).status === 0);

function fixture() {
  const handlers: Record<string, Function> = {};
  const messages: string[] = [];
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
  register({
    on: (event: string, handler: Function) => { handlers[event] = handler; },
    registerCommand: (name: string, command: any) => { handlers[name] = command.handler; },
    sendMessage: (message: any, options: any) => {
      assert.equal(options.triggerTurn, true);
      messages.push(message.content);
    },
  } as any);
  return { handlers, ctx, messages, notifications };
}

test("local music is the default; questions and remote sources cannot implicitly cause upload", () => {
  assert.deepEqual(parseAudio('"a b.flac"'), {
    path: "a b.flac", route: "local", start: 0, duration: 60, speech: false, prompt: "",
  });
  assert.equal(parseAudio("--send --start 1.5 --duration 5 'a b.m4a' What chord?").prompt, "What chord?");
  for (const invalid of ["", "song.wav question", "https://x/file.wav", "file.m3u8", "--start -1 x.wav",
    "--duration 0 x.wav", "--duration 61 x.wav", "--start NaN x.wav", "--upload x.wav", "--codex --send x.wav",
    '"missing end.wav']) {
    assert.throws(() => parseAudio(invalid));
  }
});

test("subscription sharing and unofficial routes stop before reading any file", async () => {
  const { handlers, ctx, notifications, messages } = fixture();
  Object.assign(ctx.model, { provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" });
  await handlers.audio("--send missing.wav", ctx);
  assert.match(notifications.pop()!, /OAuth/);
  ctx.modelRegistry.isUsingOAuth = () => false;
  ctx.modelRegistry.getProvider = () => ({ ...ctx.model, baseUrl: "https://api.openai.com.evil.invalid/v1" });
  await handlers.audio("--send missing.wav", ctx);
  assert.match(notifications.pop()!, /转发/);
  assert.deepEqual(messages, []);
});

test("FFmpeg encodes bounded music and speech, and only the marked turn gets the audio", {
  skip: !mediaAvailable,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-audio-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "music sample.wav");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "aevalsrc=0.2*sin(2*PI*261.63*t)|0.2*sin(2*PI*392*t):s=44100:d=4",
    "-metadata", "title=PRIVATE_TITLE", file]);
  for (const [speech, rate, channels, bitrate] of [[false, 48000, 2, 192000], [true, 24000, 1, 48000]] as const) {
    const bytes = await encodeClip(parseAudio(`${speech ? "--speech " : ""}--start 1 --duration 2 "${file}"`), root);
    assert.ok(!bytes.includes("PRIVATE_TITLE"));
    assert.ok(Math.abs(bytes.length - bitrate * 2 / 8) < (speech ? 2000 : 8000));
    const pcm = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-f", "s16le", "pipe:1"], { input: bytes });
    assert.ok(Math.abs(pcm.length / (2 * channels * rate) - 2) < 0.1);
    const probe = execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", "pipe:0"], { input: bytes });
    const [stream] = JSON.parse(probe.toString()).streams;
    assert.deepEqual([stream.codec_name, Number(stream.sample_rate), stream.channels],
      [speech ? "mp3" : "opus", rate, channels]);
  }
  await assert.rejects(encodeClip(parseAudio(`--start 99 "${file}"`), root));

  const { handlers, ctx, messages, notifications } = fixture();
  const hook = (payload: any) => handlers.before_provider_request({ payload }, ctx);
  const prior = { role: "user", content: [{ type: "input_text", text: "ordinary prompt" }] };
  const payload = { model: ctx.model.id, input: [prior] };
  let attached = false;
  ctx.waitForIdle = async () => {
    assert.equal(hook(payload), undefined);
    const message = { role: "user", content: [{ type: "input_text", text: messages[0] }] };
    payload.input.push(message);
    const sent = hook(payload);
    assert.equal(sent.input[0], prior);
    assert.equal(message.content.length, 1);
    const audio = sent.input[1].content[1];
    assert.equal(audio.type, "input_audio");
    assert.match(audio.audio_url, /^data:audio\/ogg;base64,/);
    assert.doesNotMatch(messages[0], /base64|music sample|PRIVATE_TITLE/);
    assert.equal(hook(sent), undefined);
    handlers.agent_settled();
    assert.equal(hook(payload), undefined);
    attached = true;
  };
  await handlers.audio(`--send "${file}" 和弦？`, ctx);
  assert.deepEqual(notifications, []);
  assert.equal(attached, true);
  assert.equal(hook(payload), undefined);
});

test("--codex isolates the request, checks the resolved route and returns only text to the main session", {
  skip: !mediaAvailable,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-audio-isolated-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "preview.wav");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", file]);
  const { handlers, ctx, messages } = fixture();
  const codex = { ...ctx.model };
  Object.assign(ctx.model, { provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" });
  ctx.modelRegistry.getProvider = () => codex;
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
  register({
    on() {},
    registerCommand: (name: string, command: any) => { handlers[name] = command.handler; },
    sendMessage: (message: any, options: any) => {
      assert.equal(options.triggerTurn, false);
      messages.push(message.content);
    },
  } as any);
  await handlers.audio(`--codex "${file}" identify`, ctx);
  assert.equal(ctx.model.provider, "openai");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /440Hz/);
  assert.match(messages[0], /输入 100 · 输出 8 tokens/);
  assert.doesNotMatch(messages[0], /base64|preview.wav/);
});
