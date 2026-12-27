import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { validateConfig } from '../src/validate.mjs';
import { replayJsonlRecords } from '../src/replay.mjs';
import { formatPrometheusMetrics } from '../src/metrics.mjs';

test('v3.8 PR2: validateConfig checks policy object', () => {
  const bad = validateConfig({
    providers: [{ id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKeyEnv: 'K1', models: ['m1'] }],
    lanes: [{ id: 'main', label: 'Main', models: ['p1:m1'] }],
    policy: { mode: 'invalid' },
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes('policy.mode')));
});

test('v3.8 PR2: replayJsonlRecords evaluates policy gate and emits topViolatedRules', () => {
  const cfg = {
    providers: [{ id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKeyEnv: 'K1', models: ['m1'] }],
    lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1'] }],
  };
  const jsonl = JSON.stringify({
    requestId: 'r1',
    channel: 'main',
    provider: 'badprov',
    costBreakdown: { chainTotalCostUsd: 0.05 },
    decision: { selected: { provider: 'badprov', model: 'm1' }, strategy: 'auto', inputs: { candidates: [{ provider: 'badprov', model: 'm1', status: 'eligible' }], cooldowns: [] } },
  });
  const sum = replayJsonlRecords(cfg, jsonl, {
    policy: { mode: 'enforce', rules: { maxCostPerRequestUsd: 0.01, deniedProviders: ['badprov'] } },
  });
  assert.equal(sum.policyFailed, 1);
  assert.equal(sum.results[0].policyMatch, false);
  assert.equal(sum.results[0].policyViolations.length, 2);
  assert.equal(sum.topViolatedRules.length, 2);
  assert.equal(sum.estimatedCostDeltaUsd, -0.05);
});

test('v3.8 PR2: metrics emits subswitch_canary_pass gauge', () => {
  const text = formatPrometheusMetrics({
    canaryPass: [
      { provider: 'gemini', model: 'gemini-3.1-flash-lite', pass: true },
      { provider: 'groq', model: 'qwen', pass: false },
    ],
  });
  assert.match(text, /subswitch_canary_pass\{provider="gemini",model="gemini-3\.1-flash-lite"\} 1/);
  assert.match(text, /subswitch_canary_pass\{provider="groq",model="qwen"\} 0/);
});

test('v3.8 PR2: CLI --replay --policy --json exits 0 / 1 / 2 per spec', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-gate-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  const jsonlPath = path.join(tmpDir, 'events.jsonl');
  const badJsonlPath = path.join(tmpDir, 'bad.jsonl');
  const passPolicyPath = path.join(tmpDir, 'pass.json');
  const failPolicyPath = path.join(tmpDir, 'fail.json');
  const badPolicyPath = path.join(tmpDir, 'bad-policy.json');

  try {
    fs.writeFileSync(cfgPath, JSON.stringify({
      providers: [{ id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKeyEnv: 'K1', models: ['m1'] }],
      lanes: [{ id: 'main', label: 'Main', isDefault: true, models: ['p1:m1'] }],
    }));
    fs.writeFileSync(jsonlPath, `${JSON.stringify({
      requestId: 'r1',
      channel: 'main',
      provider: 'p1',
      costBreakdown: { chainTotalCostUsd: 0.02 },
      decision: { selected: { provider: 'p1', model: 'm1' }, strategy: 'auto', inputs: { candidates: [{ provider: 'p1', model: 'm1', status: 'eligible' }], cooldowns: [] } },
    })}\n`);
    fs.writeFileSync(badJsonlPath, '{not json\n');
    fs.writeFileSync(passPolicyPath, JSON.stringify({ mode: 'enforce', rules: { maxCostPerRequestUsd: 0.1 } }));
    fs.writeFileSync(failPolicyPath, JSON.stringify({ mode: 'enforce', rules: { maxCostPerRequestUsd: 0.01 } }));
    fs.writeFileSync(badPolicyPath, JSON.stringify({ mode: 'nope' }));

    const env = { ...process.env, CONFIG_FILE_PATH: cfgPath };
    const out0 = execFileSync(process.execPath, ['src/server.mjs', '--replay', jsonlPath, '--policy', passPolicyPath, '--json'], { env, encoding: 'utf8' });
    const row0 = JSON.parse(out0.trim());
    assert.equal(row0.policyMatch, true);
    assert.deepEqual(row0.policyViolations, []);

    let code1 = 0;
    try {
      execFileSync(process.execPath, ['src/server.mjs', '--replay', jsonlPath, '--policy', failPolicyPath, '--json'], { env, encoding: 'utf8' });
    } catch (err) {
      code1 = err.status;
    }
    assert.equal(code1, 1);

    let code2Policy = 0;
    try {
      execFileSync(process.execPath, ['src/server.mjs', '--replay', jsonlPath, '--policy', badPolicyPath, '--json'], { env, stdio: 'pipe' });
    } catch (err) {
      code2Policy = err.status;
    }
    assert.equal(code2Policy, 2);

    let code2Jsonl = 0;
    try {
      execFileSync(process.execPath, ['src/server.mjs', '--replay', badJsonlPath, '--policy', passPolicyPath, '--json'], { env, stdio: 'pipe' });
    } catch (err) {
      code2Jsonl = err.status;
    }
    assert.equal(code2Jsonl, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
