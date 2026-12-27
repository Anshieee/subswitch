import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy } from '../src/proxy.mjs';
import { orderTargetsByHeadroom } from '../src/capacity.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

test('fix: Cloudflare flattens non-image content arrays (input_text / tool parts) to string while preserving image_url', async () => {
  const seenBodies = [];
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'default', label: 'Default', isDefault: true, models: ['cf:m1'] }],
      providers: [{ id: 'cf', type: 'cloudflare', baseUrl: 'https://mock.invalid/v1', apiKeyEnv: 'CF_KEY', models: ['m1'] }],
    },
    initialSecrets: { CF_KEY: 'cf-key', CLOUDFLARE_ACCOUNT_ID: 'acct-test' },
    fetchImpl: async (_url, init) => {
      seenBodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({
        id: 'chatcmpl-cf-fix',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const base = await listen(server);
  try {
    await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'default',
        messages: [
          { role: 'system', content: [{ type: 'input_text', text: 'System rule.' }] },
          { role: 'user', content: [{ type: 'text', text: 'Run' }, { type: 'tool-result', value: '42' }] },
          { role: 'user', content: [{ type: 'text', text: 'Image' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] },
        ],
      }),
    });
    assert.equal(seenBodies.length, 1);
    assert.equal(typeof seenBodies[0].messages[0].content, 'string');
    assert.equal(seenBodies[0].messages[0].content, 'System rule.');
    assert.equal(typeof seenBodies[0].messages[1].content, 'string');
    assert.ok(seenBodies[0].messages[1].content.includes('Run'));
    assert.ok(seenBodies[0].messages[1].content.includes('tool-result'));
    assert.ok(Array.isArray(seenBodies[0].messages[2].content), 'image_url message must remain multimodal array');
  } finally {
    server.close();
  }
});

test('v3.6 PR3: orderTargetsByHeadroom sorts deterministically by remaining headroom with stable ties', () => {
  const targets = [
    { id: 'exhausted', headroom: 0 },
    { id: 'unconfigured', headroom: null },
    { id: 'low', headroom: 0.2 },
    { id: 'high-a', headroom: 0.9 },
    { id: 'high-b', headroom: 0.9 },
  ];
  const ordered = orderTargetsByHeadroom(targets, (t) => t.headroom).map((t) => t.id);
  assert.deepEqual(ordered, ['high-a', 'high-b', 'low', 'unconfigured', 'exhausted']);
});
