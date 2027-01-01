// Optional cross-repository smoke: TMPDIR=$HOME/code/.tmp bun scripts/check-vps.ts
// Runs a temporary Hub, a local Fleet agent and a real Pi CLI. No model or cloud calls.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fleetSource } from './fleet-source.ts';

const { loadConfig, serveUnixSocket, createVpsMcpApp } = await fleetSource();

type McpReply = { result: { content: [{ text: string }] } };
const temp = process.env.TMPDIR;
assert(temp && temp.startsWith('/') && !/^\/tmp(\/|$)/.test(temp), 'Set a short disk-backed TMPDIR');
const dir = await mkdtemp(join(temp, 'vps-cross-'));
const file = join(dir, 'recipes.json');
const probe = join(dir, 'probe.js');
await writeFile(probe, 'return typeof Bun.version + inputs.suffix');
await writeFile(file, JSON.stringify({ scripts: { probe: { file: probe, description: 'Bun smoke' } } }));
const config = loadConfig({ VPS_MCP_AUTH_MODE: 'none', VPS_MCP_DATA_DIR: dir,
  VPS_DEFAULT_CWD: dir, VPS_MCP_RECIPES_FILE: file });
const app = createVpsMcpApp(config);
const agent = await serveUnixSocket(config.localAgentSocket);
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.handleFetch });
const url = `http://127.0.0.1:${server.port}`;
try {
  const code = `const [inventory, run, recipes, saved] = await Promise.all([
    tools.vps.hosts({}), tools.vps.exec({targets:['local'], argv:['printf','parity-42']}),
    tools.ops.recipes({}), tools.ops.script({name:'probe', args:{suffix:'-ok'}})
  ]); return [inventory.items[0].name, run.items[0].stdout, recipes.scripts.length, saved.value]`;
  const result = await fetch(url + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'codemode', arguments: { code } } }),
  }).then(r => r.json() as Promise<McpReply>);
  assert.deepEqual(JSON.parse(result.result.content[0].text), ['local', 'parity-42', 1, 'string-ok']);
  await writeFile(join(dir, 'hello'), 'hello-pi');
  const pi = Bun.spawn([process.execPath, join(import.meta.dir, 'pi-vps.ts'), '--offline', '--no-session',
    '--no-skills', '--no-mcp', '--provider', 'openai', '--model', 'gpt-6.3-astra',
    '-e', join(import.meta.dir, 'vps-offline.ts'), '-p', 'test'], {
    cwd: dir, env: { HOME: dir, PATH: process.env.PATH, TMPDIR: dir, PI_VPS_URL: url,
      PI_BIN: process.env.PI_BIN, PI_VPS_TEST_CODE: `text(await tools.read({path:'hello'})); ${code}`,
      PI_CODING_AGENT_DIR: join(dir, 'pi'), PI_OFFLINE: '1', OPENAI_API_KEY: 'offline-test' },
    stdout: 'pipe', stderr: 'pipe', timeout: 20000,
  });
  const [exit, out, err] = await Promise.all([pi.exited, new Response(pi.stdout).text(), new Response(pi.stderr).text()]);
  assert.equal(exit, 0, err + out);
  const actual = await Bun.file(join(dir, 'actual')).text();
  assert.match(actual, /hello-pi/);
  assert(actual.includes(JSON.stringify(result.result.content[0].text).slice(1,-1)), actual);
  console.log('OK: one JS body on MCP Bun and Pi native Code Mode; local read + Fleet + recipes');
} finally {
  server.stop(true);
  agent.stop(true);
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
