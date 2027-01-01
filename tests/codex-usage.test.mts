import assert from "node:assert/strict";
import test from "node:test";
import register, { formatUsage } from "../extensions/codex-usage.ts";

const headers = {
  "X-Codex-Secondary-Used-Percent": "0",
  "x-codex-secondary-window-minutes": "300",
  "x-codex-primary-used-percent": "19.5",
  "x-codex-primary-window-minutes": "10080",
  "x-codex-primary-reset-at": "1999999999",
  "set-cookie": "private",
};

test("subscription windows are named by duration and do not retain raw headers", () => {
  const text = formatUsage(headers)!;
  assert.match(text, /一周：已用 19.5%，剩余 80.5%，重置/);
  assert.match(text, /5 小时：已用 0%，剩余 100%/);
  assert.doesNotMatch(text, /private/);
  assert.equal(formatUsage({}), undefined);
  assert.equal(formatUsage({ ...headers, "x-codex-secondary-window-minutes": "1",
    "x-codex-primary-used-percent": "101" }), undefined);
});

test("command is passive and drops state on model changes or custom routes", async () => {
  const handlers: Record<string, Function> = {};
  const app = { on: (name: string, f: Function) => { handlers[name] = f; },
    registerCommand: (name: string, c: any) => { handlers[name] = c.handler; } };
  register(app as any);
  let text = "";
  const model = { provider: "openai", baseUrl: "https://api.openai.com/v1" };
  const ctx = { model, modelRegistry: { isUsingOAuth: () => true, getProvider: () => model },
    ui: { notify: (msg: string) => { text = msg; } } };
  handlers.after_provider_response({ headers }, ctx);
  await handlers["codex-usage"]("", ctx);
  assert.match(text, /80.5%/);
  handlers.model_select();
  await handlers["codex-usage"]("", ctx);
  assert.match(text, /暂无/);
  model.baseUrl = "https://custom.example/";
  handlers.after_provider_response({ headers }, ctx);
  await handlers["codex-usage"]("", ctx);
  assert.match(text, /暂无/);
});
