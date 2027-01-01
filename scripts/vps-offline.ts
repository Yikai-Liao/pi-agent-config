// Test-only Pi extension. Intercept Responses events; allow only the temporary Hub through.
import { writeFileSync } from 'node:fs';
import { fakeResponse } from './pi-binary-fixture.mjs';

export default function fixture() {
  const code = process.env.PI_VPS_TEST_CODE;
  const url = process.env.PI_VPS_URL;
  if (!code || !url || process.env.OPENAI_API_KEY !== 'offline-test') throw Error('Test harness only');
  const original = globalThis.fetch;
  let turn = 0;
  const intercept = async (address: RequestInfo | URL, options?: RequestInit) => {
    if (String(address).startsWith(url + '/')) return original(address, options);
    if (!String(address).endsWith('/responses')) throw Error('Unexpected request');
    if (++turn === 2) {
      const { input } = JSON.parse(String(options?.body)) as { input: Array<{ type?: string }> };
      writeFileSync('actual', JSON.stringify(input.filter(row => row.type?.endsWith('_output'))));
    }
    return fakeResponse(turn, code);
  };
  globalThis.fetch = Object.assign(intercept, original);
}
