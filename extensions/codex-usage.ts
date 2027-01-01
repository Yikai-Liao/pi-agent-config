import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const official = (url: unknown) => typeof url === "string" &&
  /^https:\/\/api\.openai\.com\/v1\/?$/.test(url);

function eligible({ model, modelRegistry }: ExtensionContext): boolean {
  return model?.provider === "openai" && modelRegistry.isUsingOAuth(model) &&
    official(model.baseUrl) && official(modelRegistry.getProvider("openai")?.baseUrl);
}

// Use the same passive headers as Zentui. Do not request credentials or retain full headers.
export function formatUsage(headers: Record<string, string>): string | undefined {
  const fields = new Headers(headers);
  const lines: string[] = [];
  for (const group of ["primary", "secondary"]) {
    const value = (key: string) => fields.get(`x-codex-${group}-${key}`);
    const used = Number(value("used-percent") || NaN);
    if (!Number.isFinite(used) || used < 0 || used > 100) continue;
    const minutes = Number(value("window-minutes"));
    const label = minutes === 300 ? "5 小时" : minutes === 10080 ? "一周" : undefined;
    if (!label) continue;
    const date = new Date(Number(value("reset-at") || NaN) * 1000);
    const reset = Number.isFinite(date.getTime()) ? `，重置 ${date.toLocaleString("zh-CN", { hour12: false })}` : "";
    lines.push(`${label}：已用 ${used}%，剩余 ${Math.round((100 - used) * 10) / 10}%${reset}`);
  }
  return lines.length ? lines.join("\n") : undefined;
}

export default function codexUsage(pi: ExtensionAPI) {
  let last: string | undefined;
  pi.on("session_start", () => { last = undefined; });
  pi.on("model_select", () => { last = undefined; });
  pi.on("after_provider_response", (event, ctx) => {
    if (!eligible(ctx)) { last = undefined; return; }
    const usage = formatUsage(event.headers);
    if (usage) last = `${usage}\n最后更新：${new Date().toLocaleString("zh-CN")}`;
  });
  pi.registerCommand("codex-usage", {
    description: "Show the current OpenAI OAuth account's Codex limits and local reset times",
    handler: async (_args, ctx) => {
      if (!eligible(ctx)) last = undefined;
      ctx.ui.notify(last ?? "暂无订阅用量。等待官方 /login openai 的响应返回额度信息。",
        last ? "info" : "warning");
    },
  });
}
