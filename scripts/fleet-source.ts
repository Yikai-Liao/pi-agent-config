// Only development launchers use a sibling Fleet checkout. A configured Hub needs no source tree.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export async function fleetSource() {
  const root = ['agent-fleet', 'vps-mcp-next']
    .map(name => resolve(import.meta.dir, '../..', name, 'src'))
    .find(path => existsSync(resolve(path, 'server.ts')));
  if (!root) throw Error('Install the sibling agent-fleet checkout or set PI_VPS_URL for pi-vps.ts');
  const { createVpsMcpApp } = await import(`${root}/server.ts`) as typeof import('../../agent-fleet/src/server.ts');
  const { loadConfig } = await import(`${root}/config.ts`) as typeof import('../../agent-fleet/src/config.ts');
  const { serveUnixSocket } = await import(`${root}/agent.ts`) as typeof import('../../agent-fleet/src/agent.ts');
  const { setJobsDir } = await import(`${root}/agent-jobs.ts`) as typeof import('../../agent-fleet/src/agent-jobs.ts');
  return { createVpsMcpApp, loadConfig, serveUnixSocket, setJobsDir };
}
