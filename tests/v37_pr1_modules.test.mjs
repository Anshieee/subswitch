import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  evaluateCascadeResponse,
  CASCADE_FAILURE_CODES,
} from '../src/cascade.mjs';
import { auditChainDiversity } from '../src/diversity.mjs';
import {
  importCatalogJson,
  checkCatalogProvenance,
} from '../src/catalog.mjs';
import {
  createStatusMonitor,
  normalizeStatusPayload,
} from '../src/status_monitor.mjs';

test('v3.7 cascade: evaluates all 5 failure codes in locked order with CONTENT_FILTER before EMPTY_OUTPUT', () => {
  // 1. MALFORMED_TOOL_ARGS takes priority
  const r1 = evaluateCascadeResponse({
    text: '',
    finish_reason: 'content_filter',
    toolCalls: [{ name: 'search', arguments: '{bad json' }],
  });
  assert.equal(r1.triggeredReason, CASCADE_FAILURE_CODES.MALFORMED_TOOL_ARGS);
  assert.equal(r1.escalated, true);
  assert.equal(r1.accepted, false);

  // 2. CONTENT_FILTER takes precedence over EMPTY_OUTPUT (not misclassified)
  const r2 = evaluateCascadeResponse({
    text: '',
    finish_reason: 'content_filter',
  });
  assert.equal(r2.triggeredReason, CASCADE_FAILURE_CODES.CONTENT_FILTER);
  // Default escalateOn omits content_filter -> does not escalate unless opted in
  assert.equal(r2.escalated, false);

  const r2OptIn = evaluateCascadeResponse(
    { text: '', stop_reason: 'refusal' },
    { cascadeConfig: { escalateOn: ['content_filter', 'empty_output'] } }
  );
  assert.equal(r2OptIn.triggeredReason, CASCADE_FAILURE_CODES.CONTENT_FILTER);
  assert.equal(r2OptIn.escalated, true);

  // 3. EMPTY_OUTPUT (including reasoning-only with empty final text)
  const r3 = evaluateCascadeResponse({ text: '   ', reasoning: 'thinking...' });
  assert.equal(r3.triggeredReason, CASCADE_FAILURE_CODES.EMPTY_OUTPUT);
  assert.equal(r3.escalated, true);

  // 4. FINISH_REASON_LENGTH escalates when structured or requireComplete
  const r4Default = evaluateCascadeResponse({ text: 'partial', finish_reason: 'length' });
  assert.equal(r4Default.accepted, true);
  assert.equal(r4Default.escalated, false);

  const r4Struct = evaluateCascadeResponse(
    { text: '{"a":', finish_reason: 'length' },
    { responseFormat: { type: 'json_object' } }
  );
  assert.equal(r4Struct.triggeredReason, CASCADE_FAILURE_CODES.FINISH_REASON_LENGTH);
  assert.equal(r4Struct.escalated, true);

  // 5. SCHEMA_MISMATCH
  const r5 = evaluateCascadeResponse(
    { text: '{"count":"oops"}', finish_reason: 'stop' },
    { responseSchema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'] } }
  );
  assert.equal(r5.triggeredReason, CASCADE_FAILURE_CODES.SCHEMA_MISMATCH);
  assert.equal(r5.escalated, true);
  assert.ok(r5.schemaErrors.length > 0);

  // Pre-commit only: once committed, never escalate
  const rCommitted = evaluateCascadeResponse(
    { text: '' },
    { committed: true }
  );
  assert.equal(rCommitted.accepted, false);
  assert.equal(rCommitted.escalated, false);
});

test('v3.7 diversity: flags shared host, shared credentialId, and single-vendor chains', () => {
  const fragile = auditChainDiversity([
    { provider: 'gemini', model: 'gemini-3.1-flash-lite', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', credentials: [{ id: 'k_abcd1234' }] },
    { provider: 'gemini', model: 'gemini-3.5-flash-lite', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', credentials: [{ id: 'k_abcd1234' }] },
  ], { laneId: 'live-dj' });
  assert.ok(fragile.score < 0.5);
  assert.ok(fragile.sharedDomains.some((d) => d.kind === 'host'));
  assert.ok(fragile.sharedDomains.some((d) => d.kind === 'credentialId'));
  assert.ok(fragile.sharedDomains.some((d) => d.kind === 'vendor' && d.value === 'google'));

  const diverse = auditChainDiversity([
    { provider: 'gemini', model: 'gemini-3.1-flash-lite', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', credentials: [{ id: 'gem-1' }] },
    { provider: 'groq', model: 'llama-3.3-70b', baseUrl: 'https://api.groq.com/openai/v1', credentials: [{ id: 'groq-1' }] },
  ], { laneId: 'diverse' });
  assert.equal(diverse.score, 1);
  assert.equal(diverse.sharedDomains.length, 0);
});

test('v3.7 catalog: imports OpenRouter/LiteLLM/FreeLLMAPI JSON with sha256 and Ed25519 signature verification', () => {
  const rawOr = JSON.stringify({
    data: [{ id: 'openai/gpt-4o-mini', context_length: 128000, pricing: { prompt: '0.00000015', completion: '0.0000006' } }],
  });
  const importedUnsigned = importCatalogJson({
    source: 'openrouter',
    rawJson: rawOr,
    fetchedAt: '2026-12-27T00:00:00.000Z',
  });
  assert.equal(importedUnsigned.modelCount, 1);
  assert.equal(importedUnsigned.catalogProvenance.signatureStatus, 'unsigned_verified_hash');
  assert.equal(importedUnsigned.models['openai/gpt-4o-mini'].inputPer1M, 0.15);

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const sig = crypto.sign(null, Buffer.from(rawOr, 'utf8'), privateKey).toString('base64');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const importedSigned = importCatalogJson({
    source: 'openrouter',
    rawJson: rawOr,
    fetchedAt: '2026-12-27T00:00:00.000Z',
    signatureBase64: sig,
    publicKeyPem: pubPem,
  });
  assert.equal(importedSigned.catalogProvenance.signatureStatus, 'verified');

  const stale = checkCatalogProvenance(
    { source: 'openrouter', fetchedAt: '2026-11-01T00:00:00.000Z', sha256: 'abc', signatureStatus: 'unsigned_verified_hash' },
    { expectedSha256: 'def', nowMs: Date.parse('2026-12-27T00:00:00.000Z') }
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.warnings.length, 2);

  const rawLite = JSON.stringify({
    'gpt-4o': { max_input_tokens: 128000, input_cost_per_token: 0.0000025, output_cost_per_token: 0.00001 },
  });
  assert.equal(importCatalogJson({ source: 'litellm', rawJson: rawLite }).models['gpt-4o'].inputPer1M, 2.5);

  const rawFree = JSON.stringify({ models: [{ id: 'free-model', contextWindow: 32768 }] });
  assert.equal(importCatalogJson({ source: 'freellmapi', rawJson: rawFree }).models['free-model'].contextWindow, 32768);
});

test('v3.7 status_monitor: normalizes status payloads and never throws on network error', async () => {
  assert.equal(normalizeStatusPayload({ status: { indicator: 'none' } }), 'operational');
  assert.equal(normalizeStatusPayload({ status: { indicator: 'minor' } }), 'degraded');
  assert.equal(normalizeStatusPayload({ status: { indicator: 'major' } }), 'outage');

  const monitor = createStatusMonitor({
    enabled: true,
    endpoints: {
      gemini: 'https://status.gem.invalid/summary.json',
      groq: 'https://status.groq.invalid/summary.json',
    },
    fetchImpl: async (url) => {
      if (String(url).includes('gem')) {
        return new Response(JSON.stringify({ status: { indicator: 'minor' } }), { status: 200 });
      }
      throw new Error('network down');
    },
    clock: () => Date.parse('2026-12-27T06:00:00.000Z'),
  });

  const snap = await monitor.pollAll();
  assert.equal(snap.gemini.status, 'degraded');
  assert.equal(snap.groq.status, 'unknown');
});
