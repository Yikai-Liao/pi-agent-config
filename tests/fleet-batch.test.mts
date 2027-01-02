import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Execute the actual workflow body against an in-memory fan-out, never a live provider.
const source = readFileSync(new URL("../skills/fleet-batch/deliver.js", import.meta.url), "utf8");
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const workflow = new AsyncFunction("args", "runs", source);
const gpt = "GPT Shared Across Models";
const gemini = "AGY Gemini Models";

function slices(...roles: string[]) {
  return roles.map((role, i) => ({ key: `task-${i}`, role, task: "test" }));
}

test("budget and role errors reject the batch before launching a single child", async () => {
  let calls = 0;
  const runs = { all() { calls++; return []; } };
  for (const args of [
    { slices: slices("verify", "integrate") },
    { slices: slices("routine", "verify"), quota: { pools: [{ pool: gpt, state: "empty" }] } },
    { slices: slices("routine", "challenge"), quota: { pools: [
      { pool: gemini, state: "normal" }, { pool: gemini, state: "conserve" },
    ] } },
    { slices: slices("unknown") },
    { slices: [...slices("verify"), ...slices("routine")] },
  ]) await assert.rejects(workflow(args, runs));
  assert.equal(calls, 0);
});

test("preserves roles and failure receipts without switching pools", async () => {
  const quota = { pools: [gpt, gemini].map(pool => ({ pool, state: "normal" })) };
  const result = await workflow({ quota, slices: slices("routine", "challenge", "verify", "integrate") }, {
    all(jobs: { model: string }[]) {
      assert.deepEqual(jobs.map(j => j.model), [
        "antigravity/gemini-helium:xhigh", "antigravity/gemini-4-neon:xhigh",
        "openai-codex/gpt-6.2-sol:high", "openai-codex/gpt-6.3-astra:high",
      ]);
      return jobs.map((_, i) => ({ ok: i !== 1, runId: String(i), output: "x".repeat(2000), error: "offline" }));
    },
  });
  assert.equal(result[0].evidence.length, 1200);
  assert.equal(result[1].runId, "1");
  assert.equal(result[1].error, "offline");
});
