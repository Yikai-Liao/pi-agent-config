// Test-only extension mounted by verify-pi-binary.py in a network namespace.
// These are local Responses SSE events. Never record headers, prompts, or replies.
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

export default function fixture(pi) {
  if (process.env.PI_BINARY_TEST !== 'isolated') throw Error('Run via verify-pi-binary.py');
  pi.on('session_start', async () => {
    const tools = new Set(pi.getAllTools().map(t => t.name));
    if (['subagent', 'subagent_status', 'subagent_steer', 'codemode'].every(n => tools.has(n))) {
      console.error('probe:tools');
    }
    // Exercise the exact worker path, not Pi's in-process resize fallback.
    const worker = new Worker('./src/utils/image-resize-worker.ts');
    try {
      const reply = new Promise((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
      });
      worker.postMessage({
        inputBytes: new Uint8Array(readFileSync('/pi/assets/clankolas.png')),
        mimeType: 'image/png', options: { maxWidth: 20, maxHeight: 20 },
      });
      const { result } = await reply;
      if (result?.wasResized && result.width === 20 && result.height <= 20) console.error('probe:photon');
    } finally {
      await worker.terminate();
    }
  });

  let turn = 0;
  globalThis.fetch = async (url, options) => {
    if (!String(url).endsWith('/responses')) throw Error('Unexpected offline request');
    const input = JSON.stringify(JSON.parse(options.body).input);
    const n = ++turn;
    if (n === 1 && input.includes('Shared Pi / Antigravity memory') && input.includes('auto_memory_index')) {
      console.error('probe:memory');
    }
    if (n === 2 && input.split('[Pi: mid-task steer.').length === 2) console.error('probe:steer');
    if (n === 2 && input.includes('CODEMODE-42')) console.error('probe:quickjs');
    return fakeResponse(n, 'return "CODEMODE-" + (6 * 7)');
  };
}

// Also used by the optional cross-repository Code Mode check.
export async function fakeResponse(n, code) {
  const item = n === 1 ? {
    type: 'custom_tool_call', id: 'ctc_test', call_id: 'call_test', name: 'codemode',
    input: code, status: 'completed',
  } : {
    type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'ok', annotations: [] }],
  };
  const response = { id: `resp_${n}`, status: 'completed', output: [item],
    usage: { input_tokens: 100, output_tokens: 2, total_tokens: 102 } };
  const slot = { output_index: 0, item_id: item.id, content_index: 0 };
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0,
      item: { ...item, status: 'in_progress', ...(n === 1 ? { input: '' } : { content: [] }) } },
    ...(n === 1 ? [{ type: 'response.custom_tool_call_input.delta', ...slot, delta: item.input }] : [
      { type: 'response.content_part.added', ...slot, part: { ...item.content[0], text: '' } },
      { type: 'response.output_text.delta', ...slot, delta: 'ok' },
    ]),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ];
  if (n === 1) await new Promise(resolve => setTimeout(resolve, 250)); // allow an in-flight steer
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}
