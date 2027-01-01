// Development launcher. Run from the project you want to work on. No profile/service changes.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fleetSource } from './fleet-source.ts';

const root = resolve(import.meta.dir, '..');
const temp = process.env.TMPDIR || join(homedir(), 'code/.tmp');
if (!temp.startsWith('/') || /^\/tmp(\/|$)/.test(temp)) throw Error('Set a disk-backed TMPDIR');
await mkdir(temp, { recursive: true });
process.env.TMPDIR = await realpath(temp);
if (/^\/tmp(\/|$)/.test(process.env.TMPDIR)) throw Error('TMPDIR resolves to /tmp');
const env: NodeJS.ProcessEnv = { ...process.env };
type Fleet = Awaited<ReturnType<typeof fleetSource>>;
let dir: string | undefined;
let app: ReturnType<Fleet['createVpsMcpApp']> | undefined;
let agent: Awaited<ReturnType<Fleet['serveUnixSocket']>> | undefined;
let server: Bun.Server<undefined> | undefined;
try {
  if (!env.PI_VPS_URL) {
    const { createVpsMcpApp, loadConfig, serveUnixSocket, setJobsDir } = await fleetSource();
    const data = join(process.env.TMPDIR, 'pi-vps-dev');
    await mkdir(data, { recursive: true, mode: 0o700 });
    dir = await mkdtemp(join(data, 'run-'));
    const peers = join(homedir(), '.config/vps-fleet/peers.json');
    const config = loadConfig({
      VPS_MCP_AUTH_MODE: 'none', VPS_DEFAULT_CWD: process.cwd(), VPS_MCP_DATA_DIR: data,
      VPS_AGENT_SOCKET: join(dir, 'a.sock'), VPS_MCP_RECIPES_FILE: env.VPS_MCP_RECIPES_FILE,
      VPS_MCP_PEERS_FILE: env.VPS_MCP_PEERS_FILE ?? (existsSync(peers) ? peers : undefined),
    });
    setJobsDir(join(data, 'jobs'));
    agent = await serveUnixSocket(config.localAgentSocket);
    app = createVpsMcpApp(config);
    const { handleFetch } = app;
    // One ephemeral native endpoint. Never publish the dashboard, OAuth, proxy or MCP routes.
    const token = randomBytes(32).toString('hex');
    server = Bun.serve({
      hostname: '127.0.0.1', port: 0, idleTimeout: 130,
      fetch(request) {
        if (new URL(request.url).pathname !== '/v1/operations' || request.method !== 'POST' ||
            request.headers.get('authorization') !== `Bearer ${token}`) return new Response(null, { status: 403 });
        return handleFetch(request);
      },
    });
    env.PI_VPS_URL = `http://127.0.0.1:${server.port}`;
    env.PI_VPS_TOKEN = token;
  }
  const pi = Bun.spawn([env.PI_BIN || 'pi', '--tools', '+codemode',
    '-e', join(root, 'extensions/codemode-view.ts'), '-e', join(root, 'extensions/vps/index.ts'),
    ...process.argv.slice(2)], { env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
  const stop = () => pi.kill('SIGTERM');
  const interrupt = () => {}; // The interactive Pi process receives terminal Ctrl-C directly.
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', stop);
  process.exitCode = await pi.exited;
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', stop);
} finally {
  server?.stop(true);
  await app?.close();
  agent?.stop(true);
  if (dir) await rm(dir, { recursive: true, force: true });
}
