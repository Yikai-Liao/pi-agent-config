// The workflow runs in the background. Await final results, not child launch receipts.
const results = await runs.all([
  { key: "sum", agent: "general", agentScope: "user", task: "What is 315 + 88?" },
  { key: "diff", agent: "general", model: "antigravity/gemini-4-neon", agentScope: "user", task: "What is 315 - 88?" }
]);
return results.map(({ key, runId, ok, output }) => ({ key, runId, ok, output }));
