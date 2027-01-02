import { homedir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Reuse the verified Pi OAuth adapter and agy's own account. No prompts or reset redemption.
async function gpt() {
  // Optional dependencies: an SDK checkout and the user's installed usage extension.
  // Never import code from the directory of the caller's project.
  const sdk = process.env.PI_QUOTA_SDK_ROOT || join(import.meta.dir, "../..");
  const agent = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
  if (!sdk.startsWith("/") || !agent.startsWith("/")) throw Error("Expected absolute paths");
  const { ModelRuntime, ModelRegistry } = await import(join(sdk, "node_modules/@earendil-works/pi-coding-agent/dist/index.js"));
  const { adapterForProvider, resolveUsageAuth, queryProviderUsage } =
    await import(join(agent, "npm/node_modules/@specode/pi-subscription-usage/src/query.ts"));
  const modelRegistry = new ModelRegistry(await ModelRuntime.create());
  const adapter = adapterForProvider("openai-codex");
  if (!adapter) throw Error();
  const auth = await resolveUsageAuth({modelRegistry}, {...adapter,requiresOAuth:true});
  if (!auth) throw Error();
  const report = await queryProviderUsage(adapter, auth, AbortSignal.timeout(10000), 9000);
  return report.buckets.map(b => ({
    pool: "GPT " + b.groupLabel, minutes: b.windowMinutes,
    remaining: b.remaining, reset: b.resetsAt ? b.resetsAt * 1000 : null,
  }));
}

async function gemini() {
  const {stdout} = await promisify(execFile)("agy", ["usage","--json"], {timeout:18000});
  const data = JSON.parse(stdout).command.data;
  return data.groups.flatMap(g => g.buckets.filter(b => !b.disabled).map(b => ({
    pool: "AGY " + g.name, minutes: {weekly:10080, "5h":300}[b.window],
    remaining: typeof b.remaining_fraction === "number" ? b.remaining_fraction * 100 : null,
    reset: Date.parse(b.reset_time),
  })));
}

const reports = await Promise.allSettled([gpt(), gemini()]);
const now = Date.now();
const pools = [];
for (const [i, report] of reports.entries()) {
  if (report.status !== "fulfilled" || !report.value.length) {
    pools.push({ pool: i ? "AGY" : "GPT", state: "unknown" });
    continue;
  }
  for (const r of report.value) {
    const days = (r.reset - now) / 86400000;
    if (!Number.isFinite(r.remaining) || r.remaining < 0 || r.remaining > 100 || !(days > 0)) {
      pools.push({pool:r.pool, state:"unknown"});
      continue;
    }
    const week = r.minutes === 10080;
    const state = r.remaining === 0 ? "empty"
      : r.remaining < 10 || (week && r.remaining < days * 100/7) ? "conserve" : "normal";
    pools.push({pool:r.pool, minutes:r.minutes, leftPct:+r.remaining.toFixed(2),
      resetUTC:new Date(r.reset).toISOString(), state,
      ...(week && days >= 1 ? {pointsPerDay:+(r.remaining / days).toFixed(2)} : {})});
  }
}
console.log(JSON.stringify({asOfUTC:new Date(now).toISOString(), pools}));
