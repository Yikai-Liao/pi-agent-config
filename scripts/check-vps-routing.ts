// Real Pi, real background runner, loopback model and external-job fixtures. No subscriptions.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const temp = process.env.TMPDIR;
assert(temp?.startsWith('/') && !/^\/tmp(\/|$)/.test(temp), 'Use disk-backed TMPDIR');
const dir = await mkdtemp(join(temp!, 'routed-'));
const home = join(dir, '.pi/agent');
await mkdir(home, { recursive: true });
const root = resolve(import.meta.dir, '..');
const model = 'antigravity/gemini-helium:xhigh';
const jobs: Record<string, string>[] = [];
const calls: string[] = [];
let parentTurns = 0, childTurns = 0;
const single = process.argv.includes('--single');
const task = { agent: 'general', task: 'REMOTE-TEST', model };
const spec = single ? task : { tasks: [{ agent: 'general', task: 'NATIVE-TEST' }, task], async: true };
function response(call: boolean, text: string) {
  const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'route-test', type: 'function',
    function: { name: 'subagent', arguments: JSON.stringify(spec) } }] } : { role: 'assistant', content: text };
  const chunks = [{ delta, finish_reason: null }, { delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }];
  const body = chunks.map(choice => 'data: ' + JSON.stringify({ id: 'chatcmpl-' + crypto.randomUUID(),
    object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'fixture',
    choices: [{ index: 0, ...choice }] }) + '\n\n').join('');
  return new Response(body + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  const path = new URL(req.url).pathname;
  const payload = await req.json() as { name: string; input: Record<string, string>; messages: unknown[] };
  if (path === '/v1/operations') {
    const { name, input } = payload;
    calls.push(name);
    if (name === 'catalog') return Response.json({ version: 1, tools: [{ name: 'hosts', namespace: 'vps',
      description: 'fixture', parameters: { type: 'object' }, outputSchema: { type: 'object' } }] });
    if (name === 'agent_start') jobs.push(input);
    return Response.json({ id: 'mock-42', state: name === 'agent_start' ? 'running' : 'completed',
      ...(name === 'agent_result' ? { output: 'REMOTE-DONE' } : {}) });
  }
  if (!path.endsWith('/chat/completions')) return new Response(null, { status: 404 });
  if (!JSON.stringify(payload.messages).includes('PARENT-TEST')) {
    childTurns++;
    return response(false, 'NATIVE-DONE');
  }
  return response(++parentTurns === 1, 'ACK');
} });
const url = `http://127.0.0.1:${server.port}`;
await writeFile(join(home, 'models.json'), JSON.stringify({ providers: { loopback: {
  api: 'openai-completions', apiKey: 'fixture', baseUrl: url + '/v1', models: [{ id: 'fixture', name: 'fixture' }],
} } }));
await writeFile(join(home, 'settings.json'), JSON.stringify({ packages: [root],
  defaultProvider: 'loopback', defaultModel: 'fixture', subagents: { disableBuiltins: true } }));
const cli = Bun.spawn([process.env.PI_BIN || 'pi', '--offline', '--mode', 'rpc', '--no-skills', '--no-mcp',
  '--provider', 'loopback', '--model', 'fixture'], { cwd: dir,
  env: { HOME: dir, PATH: process.env.PATH, TMPDIR: dir, PI_CODING_AGENT_DIR: home, PI_OFFLINE: '1', PI_VPS_URL: url },
  stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
const events: string[] = [];
const stream = (async () => {
  const decoder = new TextDecoder();
  for await (const chunk of cli.stdout) events.push(decoder.decode(chunk, { stream: true }));
})();
try {
  cli.stdin.write(JSON.stringify({ type: 'prompt', message: 'PARENT-TEST' }) + '\n');
  cli.stdin.flush();
  for (let i = 0; i < 420 && cli.exitCode === null; i++) {
    await Bun.sleep(180);
    const raw = events.join('');
    if (raw.includes('subagent-notify') && parentTurns >= 3) break;
    if (raw.includes('"type":"tool_execution_end"') && raw.includes('"isError":true')) break;
  }
  const raw = events.join('');
  console.log({ single, parentTurns, childTurns, calls, notify: raw.includes('subagent-notify') });
  if (process.env.DEBUG_ROUTING) {
    await writeFile(join(dir, 'events.jsonl'), raw);
    console.log(dir);
  }
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].target, 'local');
  assert.equal(jobs[0].provider, 'antigravity');
  assert.equal(jobs[0].model, 'gemini-helium:xhigh');
  assert(jobs[0].prompt.includes('REMOTE-TEST'));
  assert.equal(childTurns, single ? 0 : 1);
  assert(calls.includes('agent_result'));
  assert(raw.includes('subagent-notify'));
  assert(parentTurns >= 3);
} finally {
  cli.stdin.end();
  await Promise.race([cli.exited, Bun.sleep(2000)]);
  if (cli.exitCode === null) cli.kill();
  await stream;
  server.stop(true);
  if (!process.env.DEBUG_ROUTING) await rm(dir, { recursive: true, force: true });
}
