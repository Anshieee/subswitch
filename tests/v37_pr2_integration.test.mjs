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

test('v3.7 PR2: /api/health exposes diversity, providerStatus, and catalogProvenance; decision.inputs carries catalogSha256; /metrics emits Outcome v2 families', async () => {
  const { server } = createSwitchProxy({
    initialConfig: {
      catalogProvenance: {
        source: 'openrouter',
        fetchedAt: '2026-12-27T00:00:00.000Z',
        sha256: 'deadbeef12345678',
        signatureStatus: 'unsigned_verified_hash',
      },
      lanes: [{
        id: 'default',
        label: 'Default',
        isDefault: true,
        strategy: 'cascade',
        cascade: { escalateOn: ['empty_output', 'schema_mismatch'], maxEscalations: 1 },
        hedgeAfterMs: 2500,
        models: ['p1:gemini-3.1-flash-lite', 'p1:gemini-3.5-flash-lite'],
      }],
      providers: [
        { id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKeyEnv: 'K1', models: ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'] },
      ],
    },
    initialSecrets: { K1: 'secret-1' },
    fetchImpl: async () => new Response(JSON.stringify({
      id: 'chatcmpl-v37',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });

  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hello' }] }),
    });
    assert.equal(res.status, 200);
    await res.text();

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.ok(health.diversity && health.diversity.default, 'expected diversity audit in /api/health');
    assert.ok(health.diversity.default.score < 0.5, 'shared host/cred/vendor chain should have low diversity score');
    assert.ok(health.diversity.default.sharedDomains.some((d) => d.kind === 'host'));
    assert.ok(health.diversity.default.sharedDomains.some((d) => d.kind === 'vendor'));
    assert.deepEqual(health.providerStatus, {});
    assert.equal(health.catalogProvenance.sha256, 'deadbeef12345678');

    const ev = (health.recentEvents || []).find((e) => e.type === 'success');
    assert.ok(ev && ev.decision && ev.decision.inputs);
    assert.equal(ev.decision.inputs.catalogSha256, 'deadbeef12345678');
    assert.equal(ev.decision.strategy, 'cascade');

    const prom = await (await fetch(`${base}/metrics`)).text();
    assert.ok(prom.includes('subswitch_cascade_attempts_total'));
    assert.ok(prom.includes('subswitch_cascade_acceptance_rate'));
    assert.ok(prom.includes('subswitch_hedge_fired_total'));
    assert.ok(prom.includes('subswitch_hedge_won_total'));
  } finally {
    server.close();
  }
});
