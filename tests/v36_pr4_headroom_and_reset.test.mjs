import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy } from '../src/proxy.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

test('v3.6 PR4: quota_headroom strategy deterministically picks target with higher remaining RPM headroom', async () => {
  const fixedNow = Date.parse('2026-12-27T12:00:00.000Z');
  const seenModels = [];
  const { server } = createSwitchProxy({
    now: () => fixedNow,
    initialConfig: {
      lanes: [{
        id: 'default',
        label: 'Default',
        isDefault: true,
        strategy: 'quota_headroom',
        models: ['p1:m1', 'p2:m2'],
      }],
      providers: [
        { id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKeyEnv: 'K1', models: ['m1'], quotaLimits: { rpm: 10 } },
        { id: 'p2', baseUrl: 'https://p2.invalid/v1', apiKeyEnv: 'K2', models: ['m2'], quotaLimits: { rpm: 10 } },
      ],
    },
    initialSecrets: { K1: 'key-1', K2: 'key-2' },
    initialCapacity: {
      version: 1,
      entries: {
        'p1|m1|k_': { dayKey: '2026-12-27', dayRequests: 0, dayTokens: 0, minuteEvents: [] },
      },
    },
    fetchImpl: async (url) => {
      seenModels.push(String(url).includes('p1.invalid') ? 'p1:m1' : 'p2:m2');
      return new Response(JSON.stringify({
        id: 'chatcmpl-qh',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const base = await listen(server);
  try {
    // Request 1: tied (1.0 vs 1.0) -> picks p1:m1 (headroom drops to 0.9)
    await (await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'one' }] }),
    })).text();
    // Request 2: p2:m2 has 1.0 vs p1:m1 at 0.9 -> must pick p2:m2
    await (await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'two' }] }),
    })).text();
    assert.deepEqual(seenModels, ['p1:m1', 'p2:m2']);
  } finally {
    server.close();
  }
});

test('v3.6 PR4: alignDailyQuotaToUtcReset cools daily 429s until UTC midnight and failover emits handoffNote', async () => {
  const fixedNow = Date.parse('2026-12-27T12:00:00.000Z');
  const { server } = createSwitchProxy({
    now: () => fixedNow,
    initialConfig: {
      alignDailyQuotaToUtcReset: true,
      lanes: [{
        id: 'default',
        label: 'Default',
        isDefault: true,
        models: ['p1:m1', 'p2:m2'],
      }],
      providers: [
        { id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKeyEnv: 'K1', models: ['m1'] },
        { id: 'p2', baseUrl: 'https://p2.invalid/v1', apiKeyEnv: 'K2', models: ['m2'] },
      ],
    },
    initialSecrets: { K1: 'key-1', K2: 'key-2' },
    fetchImpl: async (url) => {
      if (String(url).includes('p1.invalid')) {
        return new Response(JSON.stringify({
          error: { message: 'Rate limit reached on tokens per day (TPD)' },
        }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '5' } });
      }
      return new Response(JSON.stringify({
        id: 'chatcmpl-ho',
        choices: [{ index: 0, message: { role: 'assistant', content: 'rescued' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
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
    const rlEv = (health.recentEvents || []).find((e) => e.type === 'rate_limit');
    assert.ok(rlEv, 'expected rate_limit event');
    assert.ok(rlEv.message.includes('12h 0m'), `expected UTC midnight cooldown (12h 0m), got: ${rlEv.message}`);

    const foEv = (health.recentEvents || []).find((e) => e.type === 'failover');
    assert.ok(foEv && typeof foEv.handoffNote === 'string' && foEv.handoffNote.startsWith('Handed off to p2:m2'));
  } finally {
    server.close();
  }
});
