import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchProxy, parseResetHeaderMs } from '../src/proxy.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function jsonResp(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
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

test('v3.8.1 #1: parseResetHeaderMs parses provider reset duration hints', () => {
  assert.equal(parseResetHeaderMs(new Headers({ 'x-ratelimit-reset-requests': '5m' })), 300_000);
  assert.equal(parseResetHeaderMs(new Headers({ 'x-ratelimit-reset-requests': '1h2m3s' })), 3_723_000);
  assert.equal(parseResetHeaderMs(new Headers({ 'x-ratelimit-reset-tokens': '45' })), 45_000);
  assert.equal(parseResetHeaderMs(new Headers({
    'x-ratelimit-reset-requests': '60s',
    'x-ratelimit-reset-tokens': '3600s',
  })), 3_600_000);
  assert.equal(parseResetHeaderMs(new Headers({})), null);
});

test('v3.8.1 #2: hedge fires then primary wins, and both-fail records hedge attempt', async () => {
  const calls1 = [];
  const srvPrimaryWins = createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'h1',
        label: 'H1',
        isDefault: true,
        models: ['pA:slow-win', 'pB:slower-lose'],
        hedgeAfterMs: 25,
        modelPricing: {
          'slow-win': { inputPer1M: 100, outputPer1M: 0 },
          'slower-lose': { inputPer1M: 200, outputPer1M: 0 },
        },
      }],
      providers: [
        { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['slow-win'] },
        { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['slower-lose'] },
      ],
    },
    initialSecrets: { KA: 'ka', KB: 'kb' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls1.push(body.model);
      if (body.model === 'slow-win') {
        await new Promise((r) => setTimeout(r, 60));
        return jsonResp({ id: 'a1', choices: [{ index: 0, message: { content: 'from primary' }, finish_reason: 'stop' }] });
      }
      await new Promise((r) => setTimeout(r, 250));
      return jsonResp({ id: 'b1', choices: [{ index: 0, message: { content: 'from hedge' }, finish_reason: 'stop' }] });
    },
  });
  const base1 = await listen(srvPrimaryWins.server);
  try {
    const res = await fetch(`${base1}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'h1', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.choices[0].message.content, 'from primary');
    assert.deepEqual(calls1, ['slow-win', 'slower-lose']);
    const prom = await (await fetch(`${base1}/metrics`)).text();
    assert.match(prom, /subswitch_hedge_fired_total\{route="h1"\} 1/);
    assert.doesNotMatch(prom, /subswitch_hedge_won_total\{route="h1"\} 1/);
  } finally {
    srvPrimaryWins.server.close();
  }

  const srvBothFail = createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'h2',
        label: 'H2',
        isDefault: true,
        models: ['pA:fail1', 'pB:fail2'],
        hedgeAfterMs: 20,
      }],
      providers: [
        { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['fail1'] },
        { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['fail2'] },
      ],
    },
    initialSecrets: { KA: 'ka', KB: 'kb' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.model === 'fail1') {
        await new Promise((r) => setTimeout(r, 50));
        throw new Error('primary network down');
      }
      await new Promise((r) => setTimeout(r, 10));
      throw new Error('hedge network down');
    },
  });
  const base2 = await listen(srvBothFail.server);
  try {
    const res = await fetch(`${base2}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'h2', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 502);
    const prom = await (await fetch(`${base2}/metrics`)).text();
    assert.match(prom, /subswitch_hedge_fired_total\{route="h2"\} 1/);
  } finally {
    srvBothFail.server.close();
  }
});

test('v3.8.1 #3: cascade escalates on finish_reason=length (structured) and malformed_tool_args', async () => {
  const calls = [];
  const srv = createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'cas',
        label: 'Cas',
        isDefault: true,
        strategy: 'cascade',
        models: ['pA:t0', 'pB:t1'],
        cascade: { maxEscalations: 2 },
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
        return jsonResp({ id: '1', choices: [{ index: 0, message: { content: '{"a":' }, finish_reason: 'length' }] });
      }
      if (calls.length === 2) {
        return jsonResp({ id: '2', choices: [{ index: 0, message: { content: '{"a":1}' }, finish_reason: 'stop' }] });
      }
      if (calls.length === 3) {
        return jsonResp({
          id: '3',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'fn', arguments: '{bad' } }] },
            finish_reason: 'tool_calls',
          }],
        });
      }
      return jsonResp({
        id: '4',
        choices: [{ index: 0, message: { role: 'assistant', content: 'fixed tool' }, finish_reason: 'stop' }],
      });
    },
  });
  const base = await listen(srv.server);
  try {
    const rLen = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'cas', response_format: { type: 'json_object' }, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(rLen.status, 200);
    assert.equal((await rLen.json()).choices[0].message.content, '{"a":1}');

    const rTool = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'cas', messages: [{ role: 'user', content: 'call fn' }] }),
    });
    assert.equal(rTool.status, 200);
    assert.equal((await rTool.json()).choices[0].message.content, 'fixed tool');

    const prom = await (await fetch(`${base}/metrics`)).text();
    assert.match(prom, /subswitch_cascade_attempts_total\{route="cas",tier="0",reason="finish_reason_length"\} 1/);
    assert.match(prom, /subswitch_cascade_attempts_total\{route="cas",tier="0",reason="malformed_tool_args"\} 1/);
  } finally {
    srv.server.close();
  }
});

test('v3.8.1 #4: cascade streaming empty response fails over and records empty_output metric', async () => {
  const calls = [];
  const srv = createSwitchProxy({
    initialConfig: {
      lanes: [{
        id: 'sc',
        label: 'SC',
        isDefault: true,
        strategy: 'cascade',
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
      if (calls.length === 1) return sseResp(['data: [DONE]\n\n']);
      return sseResp(['data: {"choices":[{"delta":{"content":"recovered"}}]}\n\n', 'data: [DONE]\n\n']);
    },
  });
  const base = await listen(srv.server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'sc', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /recovered/);
    assert.deepEqual(calls, ['t0', 't1']);
    const prom = await (await fetch(`${base}/metrics`)).text();
    assert.match(prom, /subswitch_cascade_attempts_total\{route="sc",tier="0",reason="empty_output"\} 1/);
  } finally {
    srv.server.close();
  }
});

test('v3.8.1 #5 & #6: EXPOSE_SWITCH_HEADERS includes policy headers and enforces across all 3 dialects', async () => {
  const srv = createSwitchProxy({
    initialConfig: {
      policy: { version: '1', mode: 'enforce', rules: { deniedProviders: ['p1'] } },
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1'] }],
      providers: [{ id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKeyEnv: 'K1', models: ['m1'] }],
    },
    initialSecrets: { K1: 'k1' },
    fetchImpl: async () => jsonResp({ id: 'c1', choices: [{ index: 0, message: { content: 'ok' }, finish_reason: 'stop' }] }),
  });
  const base = await listen(srv.server);
  try {
    const rChat = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'main', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(rChat.status, 403);
    assert.equal(rChat.headers.get('x-switch-policy-violation'), 'deniedProviders');
    const expose = rChat.headers.get('access-control-expose-headers') || '';
    assert.ok(expose.includes('x-switch-policy-warning'));
    assert.ok(expose.includes('x-switch-policy-violation'));

    const rMsg = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'main', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(rMsg.status, 403);

    const rResp = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'main', input: 'hi' }),
    });
    assert.equal(rResp.status, 403);
  } finally {
    srv.server.close();
  }
});

test('v3.8.1 #7 & #8: policy rejects cascade escalation target and prevents hedge firing to denied provider', async () => {
  const casCalls = [];
  const srvCas = createSwitchProxy({
    initialConfig: {
      policy: { version: '1', mode: 'enforce', rules: { deniedProviders: ['pB'] } },
      lanes: [{ id: 'c1', label: 'C1', isDefault: true, strategy: 'cascade', models: ['pA:t0', 'pB:t1'] }],
      providers: [
        { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['t0'] },
        { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['t1'] },
      ],
    },
    initialSecrets: { KA: 'ka', KB: 'kb' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      casCalls.push(body.model);
      if (body.model === 't0') return jsonResp({ id: '1', choices: [{ index: 0, message: { content: '   ' }, finish_reason: 'stop' }] });
      return jsonResp({ id: '2', choices: [{ index: 0, message: { content: 'from denied' }, finish_reason: 'stop' }] });
    },
  });
  const baseCas = await listen(srvCas.server);
  try {
    const res = await fetch(`${baseCas}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'c1', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(casCalls, ['t0']);
  } finally {
    srvCas.server.close();
  }

  const hedgeCalls = [];
  const srvHedge = createSwitchProxy({
    initialConfig: {
      policy: { version: '1', mode: 'enforce', rules: { deniedProviders: ['pB'] } },
      lanes: [{ id: 'h3', label: 'H3', isDefault: true, models: ['pA:primary', 'pB:denied-hedge'], hedgeAfterMs: 15 }],
      providers: [
        { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['primary'] },
        { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['denied-hedge'] },
      ],
    },
    initialSecrets: { KA: 'ka', KB: 'kb' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      hedgeCalls.push(body.model);
      await new Promise((r) => setTimeout(r, 40));
      return jsonResp({ id: '1', choices: [{ index: 0, message: { content: 'primary ok' }, finish_reason: 'stop' }] });
    },
  });
  const baseHedge = await listen(srvHedge.server);
  try {
    const res = await fetch(`${baseHedge}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'h3', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(hedgeCalls, ['primary']);
  } finally {
    srvHedge.server.close();
  }
});

test('v3.8.1 edge A: daily quota 429 at 00:00:01 UTC with no reset header caps cooldown to <= 30m', async () => {
  const fixedNow = Date.parse('2026-12-27T00:00:01.000Z');
  let recordedCooldownUntil = null;
  const srv = createSwitchProxy({
    now: () => fixedNow,
    onCooldownsChange: (cd) => {
      for (const v of Object.values(cd || {})) {
        if (Number.isFinite(v)) recordedCooldownUntil = v;
      }
    },
    initialConfig: {
      alignDailyQuotaToUtcReset: true,
      lanes: [{ id: 'a1', label: 'A1', isDefault: true, models: ['pA:m1', 'pB:m2'] }],
      providers: [
        { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['m1'] },
        { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['m2'] },
      ],
    },
    initialSecrets: { KA: 'ka', KB: 'kb' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.model === 'm1') {
        return jsonResp({ error: { message: 'daily quota exceeded for today' } }, 429);
      }
      return jsonResp({ id: 'ok', choices: [{ index: 0, message: { content: 'fallback ok' }, finish_reason: 'stop' }] });
    },
  });
  const base = await listen(srv.server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'a1', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.ok(recordedCooldownUntil !== null, 'expected cooldown to be recorded');
    const cdMs = recordedCooldownUntil - fixedNow;
    assert.ok(cdMs <= 30 * 60_000, `expected cooldown <= 30m, got ${cdMs}ms`);
    assert.ok(cdMs >= 15 * 60_000, `expected cooldown >= 15m floor, got ${cdMs}ms`);
  } finally {
    srv.server.close();
  }
});

test('v3.8.1 edge C: failover response sets x-switch-handoff-note header (single-line, <=200 chars, CORS-exposed)', async () => {
  const srv = createSwitchProxy({
    initialConfig: {
      lanes: [{ id: 'c-edge', label: 'CEdge', isDefault: true, models: ['pA:m1', 'pB:m2'] }],
      providers: [
        { id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: ['m1'] },
        { id: 'pB', baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'KB', models: ['m2'] },
      ],
    },
    initialSecrets: { KA: 'ka', KB: 'kb' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.model === 'm1') {
        return jsonResp({ error: { message: 'upstream error\nline2 ' + 'x'.repeat(250) } }, 503);
      }
      return jsonResp({ id: 'ok', choices: [{ index: 0, message: { content: 'rescued' }, finish_reason: 'stop' }] });
    },
  });
  const base = await listen(srv.server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'c-edge', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const note = res.headers.get('x-switch-handoff-note');
    assert.ok(note && note.includes('m2'), `expected x-switch-handoff-note mentioning m2, got ${note}`);
    assert.ok(!/[\r\n]/.test(note), 'x-switch-handoff-note must be single-line');
    assert.ok(note.length <= 200, `expected <= 200 chars, got ${note.length}`);
    const expose = res.headers.get('access-control-expose-headers') || '';
    assert.ok(expose.includes('x-switch-handoff-note'));
  } finally {
    srv.server.close();
  }
});

test('v3.8.1 edge D: decision.inputs > 16KB trims candidates and cooldowns to 10 with truncated:true', async () => {
  const models = Array.from({ length: 50 }, (_, idx) => `pA:very-long-model-name-${idx}-${'a'.repeat(180)}`);
  const initialCooldowns = {};
  for (let i = 0; i < 49; i += 1) {
    initialCooldowns[`https://a.invalid/v1|very-long-model-name-${i}-${'a'.repeat(180)}`] = Date.now() + 60_000;
  }
  const srv = createSwitchProxy({
    initialCooldowns,
    initialConfig: {
      lanes: [{ id: 'd-edge', label: 'DEdge', isDefault: true, models }],
      providers: [{ id: 'pA', baseUrl: 'https://a.invalid/v1', apiKeyEnv: 'KA', models: models.map((m) => m.slice(3)) }],
    },
    initialSecrets: { KA: 'ka' },
    fetchImpl: async () => jsonResp({ id: 'ok', choices: [{ index: 0, message: { content: 'ok' }, finish_reason: 'stop' }] }),
  });
  const base = await listen(srv.server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'd-edge', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const health = await (await fetch(`${base}/api/health`)).json();
    const ev = (health.recentEvents || []).find((e) => e.type === 'success');
    assert.ok(ev && ev.decision && ev.decision.inputs);
    assert.equal(ev.decision.inputs.truncated, true);
    assert.ok(ev.decision.inputs.candidates.length <= 10);
    assert.ok(ev.decision.inputs.cooldowns.length <= 10);
  } finally {
    srv.server.close();
  }
});
