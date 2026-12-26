import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SERVER_PATH = path.resolve('src/server.mjs');
const SRC_DIR = path.resolve('src');

test('determinism: Math.random() is absent from routing and selection code', () => {
  const allowedFiles = new Set(['proxy.mjs', 'admission.mjs']);
  const allowedLinePatterns = [
    /applyCooldownJitter/,
    /rand = Math\.random/,
    /id: `\$\{now\(\)\}-\$\{Math\.random\(\)/,
    /baseRetry \+ Math\.floor\(Math\.random\(\)/,
  ];

  const entries = fs.readdirSync(SRC_DIR).filter((f) => f.endsWith('.mjs'));
  for (const file of entries) {
    const content = fs.readFileSync(path.join(SRC_DIR, file), 'utf8');
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].includes('Math.random')) continue;
      assert.ok(allowedFiles.has(file), `unexpected Math.random() in ${file}:${i + 1}`);
      assert.ok(
        allowedLinePatterns.some((re) => re.test(lines[i])),
        `disallowed Math.random() at ${file}:${i + 1}: ${lines[i].trim()}`
      );
    }
  }
});

test('determinism: --replay --json produces identical decisionMatch across repeated offline runs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-det-'));
  const logPath = path.join(tmpDir, 'events.jsonl');
  const record = {
    path: '/v1/responses',
    matchedBy: 'default',
    model: 'default',
    messages: [{ role: 'user', content: 'Hello' }],
    decision: {
      selected: { provider: 'mock', model: 'mock:m1', credentialId: 'prod-1' },
      strategy: 'priority',
      inputs: {
        router: { matchedBy: 'default', matchedRule: null, taskHint: '' },
        candidates: [{ provider: 'mock', model: 'mock:m1', status: 'ready', skipReason: null }],
        capability: { policy: 'best-effort', reasonsPerTarget: {} },
        contextFloor: { floor: null, requestEstimate: 10, skippedTargets: [] },
        affinity: { state: 'none', key: '' },
        cooldowns: [],
        strategy: { name: 'priority', coldStart: false, effectiveStrategy: 'priority', samples: [] },
      },
    },
  };
  fs.writeFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf8');

  try {
    const run1 = execFileSync(process.execPath, [SERVER_PATH, '--replay', logPath, '--json'], { encoding: 'utf8' });
    const run2 = execFileSync(process.execPath, [SERVER_PATH, '--replay', logPath, '--json'], { encoding: 'utf8' });
    assert.equal(run1, run2);
    const parsed = JSON.parse(run1.trim());
    assert.equal(parsed.decisionMatch, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('determinism: --replay --json exits 1 when decision.inputs is tampered', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-det-tamper-'));
  const logPath = path.join(tmpDir, 'events.jsonl');
  const record = {
    path: '/v1/responses',
    matchedBy: 'default',
    model: 'default',
    messages: [{ role: 'user', content: 'Hello' }],
    decision: {
      selected: { provider: 'mock', model: 'mock:tampered-model', credentialId: 'prod-1' },
      strategy: 'priority',
      inputs: {
        router: { matchedBy: 'default', matchedRule: null, taskHint: '' },
        candidates: [{ provider: 'mock', model: 'mock:m1', status: 'ready', skipReason: null }],
        capability: { policy: 'best-effort', reasonsPerTarget: {} },
        contextFloor: { floor: null, requestEstimate: 10, skippedTargets: [] },
        affinity: { state: 'none', key: '' },
        cooldowns: [],
        strategy: { name: 'priority', coldStart: false, effectiveStrategy: 'priority', samples: [] },
      },
    },
  };
  fs.writeFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf8');

  try {
    assert.throws(
      () => execFileSync(process.execPath, [SERVER_PATH, '--replay', logPath, '--json'], { encoding: 'utf8' }),
      (err) => {
        assert.equal(err.status, 1);
        const parsed = JSON.parse(String(err.stdout || '').trim());
        assert.equal(parsed.decisionMatch, false);
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
