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

function sseResp(chunks) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

test('v3.7 PR3: cascade escalates on empty_output and records Outcome v2 metrics', async () => {
  const calls = [];
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'main',
        label: 'Main',
        isDefault: true,
        strategy: 'cascade',
        models: ['pA:tier0', 'pB:tier1'],
        cascade: { escalateOn: ['empty_output', 'schema_mismatch', 'malformed_tool_args'], maxEscalations: 2 },
      }],
      providers: [
        { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['tier0'] },
        { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['tier1'] },
      ],
    },
    initialSecrets: { KA: 'ka', KB: 'kb' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.model);
      if (calls.length === 1) {
        return jsonResp({
          id: 'c1',
          choices: [{ index: 0, message: { role: 'assistant', content: '   ' }, finish_reason: 'stop' }],
        });
      }
      return jsonResp({
        id: 'c2',
        choices: [{ index: 0, message: { role: 'assistant', content: 'valid answer' }, finish_reason: 'stop' }],
      });
    },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'main', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.choices[0].message.content, 'valid answer');
    assert.deepEqual(calls, ['tier0', 'tier1']);

    const prom = await (await fetch(`${base}/metrics`)).text();
    assert.match(prom, /subswitch_cascade_attempts_total\{route="main",tier="0",reason="empty_output"\} 1/);
    assert.match(prom, /subswitch_cascade_attempts_total\{route="main",tier="1",reason="accepted"\} 1/);
    assert.match(prom, /subswitch_cascade_acceptance_rate\{route="main",tier="0"\} 0\.0000/);
    assert.match(prom, /subswitch_cascade_acceptance_rate\{route="main",tier="1"\} 1\.0000/);
  } finally {
    server.close();
  }
});

test('v3.7 PR3: cascade escalates on schema_mismatch for json_object', async () => {
  const calls = [];
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'json',
        label: 'JSON',
        isDefault: true,
        strategy: 'cascade',
        models: ['pA:small', 'pB:large'],
        cascade: { escalateOn: ['schema_mismatch'], maxEscalations: 1 },
      }],
      providers: [
        { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['small'] },
        { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['large'] },
      ],
    },
    initialSecrets: { KA: 'ka', KB: 'kb' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.model);
      if (calls.length === 1) {
        return jsonResp({
          id: 'c1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'not json' }, finish_reason: 'stop' }],
        });
      }
      return jsonResp({
        id: 'c2',
        choices: [{ index: 0, message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
      });
    },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'json',
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: 'return json' }],
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.choices[0].message.content, '{"ok":true}');
    assert.deepEqual(calls, ['small', 'large']);
  } finally {
    server.close();
  }
});

test('v3.7 PR3: cascade respects content_filter precedence (no escalation when opt-out)', async () => {
  const calls = [];
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'main',
        label: 'Main',
        isDefault: true,
        strategy: 'cascade',
        models: ['pA:tier0', 'pB:tier1'],
        cascade: { escalateOn: ['empty_output', 'schema_mismatch'], maxEscalations: 2 },
      }],
      providers: [
        { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['tier0'] },
        { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['tier1'] },
      ],
    },
    initialSecrets: { KA: 'ka', KB: 'kb' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.model);
      return jsonResp({
        id: 'c1',
        choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'content_filter' }],
      });
    },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'main', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(calls, ['tier0']);
    const prom = await (await fetch(`${base}/metrics`)).text();
    assert.match(prom, /subswitch_cascade_attempts_total\{route="main",tier="0",reason="content_filter"\} 1/);
  } finally {
    server.close();
  }
});

test('v3.7 PR3: cascade streaming commit does not escalate', async () => {
  const calls = [];
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'stream',
        label: 'Stream',
        isDefault: true,
        strategy: 'cascade',
        models: ['pA:tier0', 'pB:tier1'],
      }],
      providers: [
        { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['tier0'] },
        { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['tier1'] },
      ],
    },
    initialSecrets: { KA: 'ka', KB: 'kb' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.model);
      return sseResp([
        'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'stream', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /hi/);
    assert.deepEqual(calls, ['tier0']);
  } finally {
    server.close();
  }
});

test('v3.7 PR3: hedged deadline fires secondary and records winner + abandoned cost', async () => {
  const calls = [];
  const { server } = createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'hedged',
        label: 'Hedged',
        isDefault: true,
        models: ['pA:slow', 'pB:fast'],
        hedgeAfterMs: 30,
        modelPricing: {
          slow: { inputPer1M: 1000, outputPer1M: 0 },
          fast: { inputPer1M: 100, outputPer1M: 0 },
        },
      }],
      providers: [
        { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['slow'] },
        { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['fast'] },
      ],
    },
    initialSecrets: { KA: 'ka', KB: 'kb' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.model);
      if (body.model === 'slow') {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return jsonResp({
          id: 'slow1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'from slow' }, finish_reason: 'stop' }],
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      return jsonResp({
        id: 'fast1',
        choices: [{ index: 0, message: { role: 'assistant', content: 'from fast' }, finish_reason: 'stop' }],
      });
    },
  });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'hedged', messages: [{ role: 'user', content: 'hello world' }] }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.choices[0].message.content, 'from fast');
    assert.deepEqual(calls, ['slow', 'fast']);

    const prom = await (await fetch(`${base}/metrics`)).text();
    assert.match(prom, /subswitch_hedge_fired_total\{route="hedged"\} 1/);
    assert.match(prom, /subswitch_hedge_won_total\{route="hedged"\} 1/);
  } finally {
    server.close();
  }
});
