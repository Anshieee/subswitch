/**
 * SUB/SWITCH v3.8.0 — Deterministic Model-Change Canary Runner.
 *
 * Executes static structural probes against configured targets without any
 * LLM-as-a-judge. Compares normalized probe signatures against the last
 * known-good baseline persisted in `data/canary-state.json`.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { validateJsonAgainstSchema } from './schema.mjs';

export const DEFAULT_CANARY_PROBES = Object.freeze([
  {
    id: 'json-contract',
    description: 'Returns valid JSON matching a strict two-field schema.',
    messages: [{ role: 'user', content: 'Return ONLY JSON: {"ok":true,"code":200}' }],
    response_format: { type: 'json_object' },
    expectJsonSchema: {
      type: 'object',
      required: ['ok', 'code'],
      properties: {
        ok: { type: 'boolean' },
        code: { type: 'integer' },
      },
      additionalProperties: false,
    },
    expectFinishReason: 'stop',
    maxTokens: 64,
  },
  {
    id: 'exact-token',
    description: 'Contains exact sentinel token without refusal.',
    messages: [{ role: 'user', content: 'Reply with the single word: PONG' }],
    expectRegex: 'PONG',
    expectFinishReason: 'stop',
    minOutputTokens: 1,
    maxOutputTokens: 32,
    maxTokens: 32,
  },
]);

export function loadCanaryProbes(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return [...DEFAULT_CANARY_PROBES];
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : [...DEFAULT_CANARY_PROBES];
  } catch {
    return [...DEFAULT_CANARY_PROBES];
  }
}

export function evaluateCanaryProbe(probe, response = {}, latencyMs = 0) {
  const errors = [];
  const text = String(response?.text ?? '');
  const finishReason = String(response?.finishReason ?? response?.finish_reason ?? '').toLowerCase();
  const outputTokens = Number(response?.outputTokens ?? response?.usage?.completion_tokens);

  if (probe.expectFinishReason && finishReason && finishReason !== String(probe.expectFinishReason).toLowerCase()) {
    errors.push(`finish_reason "${finishReason}" != expected "${probe.expectFinishReason}"`);
  }
  if (probe.expectRegex) {
    const re = new RegExp(probe.expectRegex, probe.regexFlags || 'i');
    if (!re.test(text)) {
      errors.push(`output did not match /${probe.expectRegex}/`);
    }
  }
  if (probe.expectJsonSchema) {
    let parsed = null;
    try {
      parsed = JSON.parse(text.trim());
    } catch {
      errors.push('output is not valid JSON');
    }
    if (parsed !== null) {
      const res = validateJsonAgainstSchema(parsed, probe.expectJsonSchema);
      if (!res.ok) errors.push(...(res.errors || ['schema validation failed']).slice(0, 3));
    }
  }
  if (probe.expectToolCall) {
    const tcs = Array.isArray(response?.toolCalls) ? response.toolCalls : [];
    const found = tcs.find((tc) => (tc?.name || tc?.function?.name) === probe.expectToolCall.name);
    if (!found) {
      errors.push(`missing expected tool call "${probe.expectToolCall.name}"`);
    } else if (probe.expectToolCall.argsSchema) {
      const rawArgs = found.arguments ?? found.function?.arguments;
      let parsedArgs = rawArgs;
      if (typeof rawArgs === 'string') {
        try {
          parsedArgs = JSON.parse(rawArgs);
        } catch {
          errors.push(`invalid JSON args for tool "${probe.expectToolCall.name}"`);
          parsedArgs = null;
        }
      }
      if (parsedArgs !== null) {
        const res = validateJsonAgainstSchema(parsedArgs, probe.expectToolCall.argsSchema);
        if (!res.ok) errors.push(...(res.errors || ['tool args schema mismatch']).slice(0, 3));
      }
    }
  }
  if (Number.isFinite(probe.minOutputTokens) && Number.isFinite(outputTokens) && outputTokens < probe.minOutputTokens) {
    errors.push(`outputTokens ${outputTokens} < minOutputTokens ${probe.minOutputTokens}`);
  }
  if (Number.isFinite(probe.maxOutputTokens) && Number.isFinite(outputTokens) && outputTokens > probe.maxOutputTokens) {
    errors.push(`outputTokens ${outputTokens} > maxOutputTokens ${probe.maxOutputTokens}`);
  }
  if (Number.isFinite(probe.maxLatencyMs) && latencyMs > probe.maxLatencyMs) {
    errors.push(`latencyMs ${Math.round(latencyMs)} > maxLatencyMs ${probe.maxLatencyMs}`);
  }

  return {
    id: probe.id || 'unnamed',
    ok: errors.length === 0,
    finishReason: finishReason || null,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
    latencyMs: Math.round(Math.max(0, Number(latencyMs) || 0)),
    errors: errors.slice(0, 5),
  };
}

function extractResponse(body) {
  if (!body || typeof body !== 'object') {
    return { text: '', finishReason: '', toolCalls: [], outputTokens: NaN };
  }
  const ch = Array.isArray(body.choices) ? body.choices[0] : null;
  const msg = ch?.message || {};
  const text = typeof msg.content === 'string'
    ? msg.content
    : (Array.isArray(msg.content) ? msg.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('') : '');
  return {
    text,
    finishReason: ch?.finish_reason || '',
    toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
    outputTokens: Number(body.usage?.completion_tokens),
  };
}

export function loadCanaryState(statePath) {
  try {
    if (!statePath || !fs.existsSync(statePath)) return { targets: {} };
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.targets ? parsed : { targets: {} };
  } catch {
    return { targets: {} };
  }
}

export function saveCanaryState(statePath, state) {
  if (!statePath) return;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

export async function runCanarySuite({
  target,
  probes = DEFAULT_CANARY_PROBES,
  fetchImpl = globalThis.fetch,
  previousState = null,
  now = () => Date.now(),
} = {}) {
  const targetKey = `${target.provider}:${target.model}`;
  const results = [];
  for (const probe of probes) {
    const start = now();
    const url = `${String(target.baseUrl || '').replace(/\/+$/, '')}/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`;
    const body = {
      model: target.upstreamModel || target.model,
      messages: probe.messages || [],
      max_tokens: probe.maxTokens || 64,
      ...(probe.response_format ? { response_format: probe.response_format } : {}),
    };
    try {
      const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body) });
      const elapsed = now() - start;
      if (!res.ok) {
        results.push({
          id: probe.id || 'unnamed',
          ok: false,
          finishReason: null,
          outputTokens: null,
          latencyMs: Math.round(Math.max(0, elapsed)),
          errors: [`HTTP ${res.status}`],
        });
        continue;
      }
      const parsed = await res.json();
      results.push(evaluateCanaryProbe(probe, extractResponse(parsed), elapsed));
    } catch (err) {
      results.push({
        id: probe.id || 'unnamed',
        ok: false,
        finishReason: null,
        outputTokens: null,
        latencyMs: Math.round(Math.max(0, now() - start)),
        errors: [String(err?.message || err)],
      });
    }
  }

  const pass = results.every((r) => r.ok);
  const sigPayload = results.map((r) => ({ id: r.id, ok: r.ok, finishReason: r.finishReason }));
  const signatureHash = crypto.createHash('sha256').update(JSON.stringify(sigPayload)).digest('hex').slice(0, 16);
  const prevHash = previousState?.targets?.[targetKey]?.baselineHash || null;
  const drifted = Boolean(prevHash && prevHash !== signatureHash);

  return {
    targetKey,
    provider: target.provider,
    model: target.model,
    pass,
    drifted,
    signatureHash,
    baselineHash: pass ? signatureHash : (prevHash || signatureHash),
    checkedAt: new Date(now()).toISOString(),
    probes: results,
  };
}
