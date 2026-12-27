import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  normalizePolicyConfig,
  validatePolicyConfig,
  computePolicyHash,
  evaluatePolicy,
} from '../src/policy.mjs';
import {
  evaluateCanaryProbe,
  runCanarySuite,
  loadCanaryState,
  saveCanaryState,
} from '../src/canary.mjs';

test('v3.8 PR1: policy hash is deterministic and stable across key order', () => {
  const h1 = computePolicyHash({ version: '1', mode: 'enforce', rules: { maxCostPerRequestUsd: 0.05, deniedProviders: ['b', 'a'] } });
  const h2 = computePolicyHash({ rules: { deniedProviders: ['b', 'a'], maxCostPerRequestUsd: 0.05 }, mode: 'enforce', version: '1' });
  assert.equal(h1, h2);
  assert.equal(h1.length, 16);
});

test('v3.8 PR1: validatePolicyConfig rejects bad modes and ratios', () => {
  assert.equal(validatePolicyConfig({ mode: 'block' }).ok, false);
  assert.equal(validatePolicyConfig({ rules: { maxAbandonedCostRatio: 1.5 } }).ok, false);
  assert.equal(validatePolicyConfig({ mode: 'enforce', rules: { maxCostPerRequestUsd: 0.02, requireDiversity: true } }).ok, true);
});

test('v3.8 PR1: evaluatePolicy enforces cost, provider, cascade, diversity, and abandoned ratio predicates', () => {
  const policy = {
    version: '1',
    mode: 'enforce',
    rules: {
      maxCostPerRequestUsd: 0.01,
      maxFallbackCostMultiple: 2,
      requireDiversity: true,
      allowedProviders: ['gemini', 'groq'],
      deniedProviders: ['badprov'],
      allowedRegions: ['us', 'eu'],
      requireDeterministicCascadeOnly: true,
      maxAbandonedCostRatio: 0.25,
    },
  };

  const failRes = evaluatePolicy(policy, {
    provider: 'badprov',
    region: 'ap',
    requestCostUsd: 0.05,
    baselineCostUsd: 0.01,
    abandonedAttemptCostUsd: 0.5,
    attemptCostUsdTotal: 1.0,
    cascadeConfig: { judgeModel: 'gpt-x' },
    diversity: { sharedDomains: [{ kind: 'host', value: 'api.example.com' }], warnings: ['Shared host'] },
  });
  assert.equal(failRes.ok, false);
  assert.ok(failRes.violations.some((v) => v.id === 'maxCostPerRequestUsd'));
  assert.ok(failRes.violations.some((v) => v.id === 'maxFallbackCostMultiple'));
  assert.ok(failRes.violations.some((v) => v.id === 'requireDiversity'));
  assert.ok(failRes.violations.some((v) => v.id === 'allowedProviders'));
  assert.ok(failRes.violations.some((v) => v.id === 'deniedProviders'));
  assert.ok(failRes.violations.some((v) => v.id === 'allowedRegions'));
  assert.ok(failRes.violations.some((v) => v.id === 'requireDeterministicCascadeOnly'));
  assert.ok(failRes.violations.some((v) => v.id === 'maxAbandonedCostRatio'));

  const warnPolicy = { ...policy, mode: 'warn' };
  const warnRes = evaluatePolicy(warnPolicy, { provider: 'badprov', requestCostUsd: 0.05 });
  assert.equal(warnRes.ok, true);
  assert.equal(warnRes.violations.length, 0);
  assert.ok(warnRes.warnings.length >= 2);
});

test('v3.8 PR1: normalizePolicyConfig handles null gracefully', () => {
  assert.equal(normalizePolicyConfig(null), null);
  const empty = evaluatePolicy(null, {});
  assert.equal(empty.ok, true);
  assert.equal(empty.policyHash, null);
});

test('v3.8 PR1: evaluateCanaryProbe checks schema, regex, finish_reason, and token bands', () => {
  const probe = {
    id: 'p1',
    expectJsonSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
    expectFinishReason: 'stop',
    minOutputTokens: 2,
    maxOutputTokens: 20,
  };
  const pass = evaluateCanaryProbe(probe, { text: '{"ok":true}', finishReason: 'stop', outputTokens: 5 }, 100);
  assert.equal(pass.ok, true);

  const fail = evaluateCanaryProbe(probe, { text: 'not-json', finishReason: 'length', outputTokens: 1 }, 100);
  assert.equal(fail.ok, false);
  assert.ok(fail.errors.length >= 3);
});

test('v3.8 PR1: runCanarySuite detects drift and persists baseline state', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-canary-'));
  const statePath = path.join(tmpDir, 'canary-state.json');
  try {
    const probes = [{ id: 'ping', messages: [{ role: 'user', content: 'ping' }], expectRegex: 'PONG', expectFinishReason: 'stop' }];
    const target = { provider: 'pA', model: 'm1', baseUrl: 'https://a.invalid/v1', apiKey: 'k1' };

    const r1 = await runCanarySuite({
      target,
      probes,
      fetchImpl: async () => new Response(JSON.stringify({
        choices: [{ message: { content: 'PONG' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    assert.equal(r1.pass, true);
    assert.equal(r1.drifted, false);

    const state = { targets: { [r1.targetKey]: { baselineHash: r1.baselineHash, pass: r1.pass, checkedAt: r1.checkedAt } } };
    saveCanaryState(statePath, state);
    const loaded = loadCanaryState(statePath);
    assert.equal(loaded.targets['pA:m1'].baselineHash, r1.baselineHash);

    const r2 = await runCanarySuite({
      target,
      probes,
      previousState: loaded,
      fetchImpl: async () => new Response(JSON.stringify({
        choices: [{ message: { content: 'unexpected' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    assert.equal(r2.pass, false);
    assert.equal(r2.drifted, true);
    assert.equal(r2.baselineHash, r1.baselineHash);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
