import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy } from '../src/proxy.mjs';
import { V3_SCRIPT } from '../src/ui_v3.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

test('v3.6 PR2: /api/health exposes capacity meter with safe keys and live request counts', async () => {
  const snapshots = [];
  const rawSecret = 'sk-proj-supersecretkeyvalue123456';
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'default',
        label: 'Default',
        isDefault: true,
        models: ['mock:m1'],
      }],
      providers: [{
        id: 'mock',
        baseUrl: 'https://mock.invalid/v1',
        apiKeyEnv: 'M_KEY',
        models: ['m1'],
      }],
    },
    initialSecrets: { M_KEY: rawSecret },
    onCapacityChange: (snap) => snapshots.push(snap),
    fetchImpl: async () => new Response(JSON.stringify({
      id: 'chatcmpl-cap-1',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });

  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    await res.text();

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.ok(health.capacity, 'expected capacity summary in /api/health');
    assert.equal(health.capacity.listed, 1);
    assert.equal(health.capacity.reachable, 1);
    assert.equal(health.capacity.exhausted, 0);
    assert.ok(String(health.capacity.nextUtcResetAt || '').endsWith('Z'));
    assert.equal(health.capacity.items.length, 1);

    const item = health.capacity.items[0];
    assert.ok(!item.key.includes('sk-proj'), 'raw API key must never appear in capacity key');
    assert.equal(item.minute.requests, 1);
    assert.equal(item.day.requests, 1);
    assert.equal(snapshots.length, 1);

    assert.ok(V3_SCRIPT.includes("'Capacity'"));
    assert.ok(V3_SCRIPT.includes('exhausted · reset '));
  } finally {
    server.close();
  }
});
