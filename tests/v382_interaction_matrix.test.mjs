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

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('v3.8.2 Block 1: cascade x cheapest_healthy escalates from cheapest to next-cheapest', async () => {
  const calls = [];
  const srv = createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'cheap-cas',
        label: 'CheapCas',
        isDefault: true,
        strategy: 'cheapest_healthy',
        cascade: { enabled: true, maxEscalations: 2 },
        models: ['pA:expensive', 'pB:cheapest', 'pC:mid'],
        modelPricing: {
          expensive: { inputPer1M: 100, outputPer1M: 100 },
          cheapest: { inputPer1M: 1, outputPer1M: 1 },
          mid: { inputPer1M: 10, outputPer1M: 10 },
        },
      }],
      providers: [
        { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['expensive'] },
        { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['cheapest'] },
        { id: 'pC', baseUrl: 'https://c.invalid/v1', apiKeyEnv: 'KC', models: ['mid'] },
      ],
    },
    initialSecrets: { KA: 'ka', KB: 'kb', KC: 'kc' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.model);
      if (body.model === 'cheapest') {
        return jsonResp({ id: '1', choices: [{ index: 0, message: { content: '   ' }, finish_reason: 'stop' }] });
      }
      return jsonResp({ id: '2', choices: [{ index: 0, message: { content: `ok:${body.model}` }, finish_reason: 'stop' }] });
    },
  });
  const base = await listen(srv.server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'cheap-cas', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.choices[0].message.content, 'ok:mid');
    assert.deepEqual(calls, ['cheapest', 'mid']);
  } finally {
    srv.server.close();
  }
});

test('v3.8.2 Block 1: cascade x quota_headroom, fastest_healthy, and auto all escalate deterministically', async () => {
  for (const strategy of ['quota_headroom', 'fastest_healthy', 'auto']) {
    const calls = [];
    const srv = createSwitchProxy({
      initialConfig: {
        lanes: [{
          id: `lane-${strategy}`,
          label: strategy,
          isDefault: true,
          strategy,
          cascade: { enabled: true, maxEscalations: 2 },
          models: ['pA:t0', 'pB:t1'],
        }],
        providers: [
          { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['t0'] },
          { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['t1'] },
        ],
      },
      initialSecrets: { KA: 'ka', KB: 'kb' },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        calls.push(body.model);
        if (calls.length === 1) {
          return jsonResp({ id: '1', choices: [{ index: 0, message: { content: '' }, finish_reason: 'stop' }] });
        }
        return jsonResp({ id: '2', choices: [{ index: 0, message: { content: `ok:${strategy}` }, finish_reason: 'stop' }] });
      },
    });
    const base = await listen(srv.server);
    try {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: `lane-${strategy}`, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).choices[0].message.content, `ok:${strategy}`);
      assert.equal(calls.length, 2, `expected 2 calls for cascade x ${strategy}`);
    } finally {
      srv.server.close();
    }
  }
});

test('v3.8.2 Block 2: cascade x policy x hedge skips denied provider without hedging or billing it', async () => {
  const calls = [];
  const srv = createSwitchProxy({
    initialConfig: {
      policy: { version: '1', mode: 'enforce', rules: { deniedProviders: ['pDenied'] } },
      lanes: [{
        id: 'tri',
        label: 'Tri',
        isDefault: true,
        strategy: 'cascade',
        hedgeAfterMs: 15,
        cascade: { maxEscalations: 2 },
        models: ['pA:t0', 'pDenied:tDenied', 'pB:t1'],
      }],
      providers: [
        { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['t0'] },
        { id: 'pDenied', baseUrl: 'https://denied.invalid/v1', apiKeyEnv: 'KD', models: ['tDenied'] },
        { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['t1'] },
      ],
    },
    initialSecrets: { KA: 'ka', KD: 'kd', KB: 'kb' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.model);
      if (body.model === 't0') {
        await new Promise((r) => setTimeout(r, 35));
        return jsonResp({ id: '1', choices: [{ index: 0, message: { content: '   ' }, finish_reason: 'stop' }] });
      }
      if (body.model === 'tDenied') {
        throw new Error('Denied provider must never be called');
      }
      return jsonResp({ id: '3', choices: [{ index: 0, message: { content: 'allowed fallback' }, finish_reason: 'stop' }] });
    },
  });
  const base = await listen(srv.server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'tri', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).choices[0].message.content, 'allowed fallback');
    assert.deepEqual(calls, ['t0', 't1']);
    const prom = await (await fetch(`${base}/metrics`)).text();
    assert.doesNotMatch(prom, /subswitch_hedge_fired_total\{route="tri"\} 1/);
  } finally {
    srv.server.close();
  }
});

test('v3.8.2 Block 3: cross-lane shared quota counter is not double-decremented across strategies', async () => {
  const srv = createSwitchProxy({
    initialConfig: {
      quotaLimits: {
        'pShared:m1': { rpm: 10, rpd: 100 },
      },
      lanes: [
        { id: 'lane-a', label: 'A', isDefault: true, strategy: 'quota_headroom', models: ['pShared:m1'] },
        { id: 'lane-b', label: 'B', strategy: 'cheapest_healthy', models: ['pShared:m1'] },
      ],
      providers: [
        { id: 'pShared', baseUrl: 'https://shared.invalid/v1', apiKeyEnv: 'KS', models: ['m1'] },
      ],
    },
    initialSecrets: { KS: 'ks' },
    fetchImpl: async () => jsonResp({ id: 'ok', choices: [{ index: 0, message: { content: 'ok' }, finish_reason: 'stop' }] }),
  });
  const base = await listen(srv.server);
  try {
    const rA = await fetch(`${base}/v1/lanes/lane-a/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'lane-a', messages: [{ role: 'user', content: 'from A' }] }),
    });
    assert.equal(rA.status, 200);
    const rB = await fetch(`${base}/v1/lanes/lane-b/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'lane-b', messages: [{ role: 'user', content: 'from B' }] }),
    });
    assert.equal(rB.status, 200);

    const health = await (await fetch(`${base}/api/health`)).json();
    const capItems = Array.isArray(health.capacity?.items) ? health.capacity.items : [];
    assert.ok(capItems.length >= 1, 'expected shared capacity entry in /api/health');
    const shared = capItems.find((e) => String(e.key || '').startsWith('pShared|m1|')) || capItems[0];
    assert.equal(shared.day.requests, 2);
  } finally {
    srv.server.close();
  }
});
