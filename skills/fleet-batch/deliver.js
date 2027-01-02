// subagent_workflow({file:"/absolute/path/to/skills/fleet-batch/deliver.js",
//   args:{quota, slices:[{key:"repro",role:"verify",task:"..."}, {key:"check",role:"routine",task:"..."}]}})
// Independent scopes only. Include absolute paths, ownership, baseline and acceptance.
// routine / optimize / challenge use the external Hub: only approved nonsensitive evidence.
// Pass args.quota from the current quota.ts report for bulk jobs. Never auto-switch providers.
const routes = {
  routine: "antigravity/gemini-helium:xhigh",
  verify: "openai-codex/gpt-6.2-sol:high",
  optimize: "antigravity/gemini-helium:xhigh",
  challenge: "antigravity/gemini-4-neon:xhigh",
  integrate: "openai-codex/gpt-6.3-astra:high",
};
const keys = new Set();
const tasks = args.slices.map(({ key, role, task }) => {
  if (!Object.hasOwn(routes, role) || !key || keys.has(key) || !task.trim()) {
    throw new Error("Expected unique key, role routine/verify/optimize/challenge/integrate and bounded task");
  }
  keys.add(key);
  return {
    key, agent: "general", model: routes[role],
    task: role + ": " + task + "\n仅做所分切片，不再派工。返回结论、原始证据位置、实际验法与缺口，限 500 字。",
  };
});
// Check the whole batch before handing any work to the Hub.
for (const [pool, prefix] of [["GPT Shared Across Models","openai-codex/"],["AGY Gemini Models","antigravity/"]]) {
  const count = tasks.filter(t => t.model.startsWith(prefix)).length;
  if (!count) continue;
  const windows = (args.quota?.pools || []).filter(w => w.pool === pool);
  if (windows.some(w => w.state === "empty")) throw new Error(pool + ": exhausted");
  if (count > 1 && (!windows.length || windows.some(w => w.state !== "normal"))) {
    throw new Error(pool + ": limit to one essential slice or check current quota");
  }
}
const results = await runs.all(tasks);
return results.map((r, i) => ({
  key: tasks[i].key, ok: r.ok, runId: r.runId,
  evidence: (r.output || "").slice(0, 1200),
  error: r.ok ? null : String(r.error || r.state).slice(0, 400),
}));
