/**
 * SUB/SWITCH v3.7.0 — Offline Catalog Provenance & Signed Importers.
 *
 * Parses local read-only JSON snapshots from FreeLLMAPI, OpenRouter, or LiteLLM
 * with zero network access and zero npm dependencies. Computes sha256 hashes and
 * verifies optional detached signatures via Node's built-in `node:crypto`.
 */
import crypto from 'node:crypto';

export function sha256Hex(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

export function verifyDetachedSignature({ rawContent, signatureBase64 = '', publicKeyPem = '' } = {}) {
  const sig = String(signatureBase64 || '').trim();
  const pub = String(publicKeyPem || '').trim();
  if (!sig || !pub) return 'unsigned_verified_hash';
  try {
    const ok = crypto.verify(
      null,
      Buffer.from(rawContent, 'utf8'),
      pub,
      Buffer.from(sig, 'base64')
    );
    return ok ? 'verified' : 'invalid_signature';
  } catch {
    try {
      const ok = crypto.verify(
        'sha256',
        Buffer.from(rawContent, 'utf8'),
        pub,
        Buffer.from(sig, 'base64')
      );
      return ok ? 'verified' : 'invalid_signature';
    } catch {
      return 'invalid_signature';
    }
  }
}

function normalizeModelsFromSource(source, parsed) {
  const models = {};
  if (source === 'openrouter') {
    const list = Array.isArray(parsed?.data) ? parsed.data : (Array.isArray(parsed) ? parsed : []);
    for (const item of list) {
      const id = String(item?.id || '').trim();
      if (!id) continue;
      const inPerTok = Number(item?.pricing?.prompt);
      const outPerTok = Number(item?.pricing?.completion);
      models[id] = {
        contextWindow: Number.isFinite(Number(item?.context_length)) ? Number(item.context_length) : null,
        inputPer1M: Number.isFinite(inPerTok) ? Number((inPerTok * 1_000_000).toFixed(4)) : null,
        outputPer1M: Number.isFinite(outPerTok) ? Number((outPerTok * 1_000_000).toFixed(4)) : null,
      };
    }
  } else if (source === 'litellm') {
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [id, entry] of Object.entries(parsed)) {
        if (!entry || typeof entry !== 'object') continue;
        const inPerTok = Number(entry.input_cost_per_token);
        const outPerTok = Number(entry.output_cost_per_token);
        models[id] = {
          contextWindow: Number.isFinite(Number(entry.max_input_tokens ?? entry.max_tokens))
            ? Number(entry.max_input_tokens ?? entry.max_tokens)
            : null,
          inputPer1M: Number.isFinite(inPerTok) ? Number((inPerTok * 1_000_000).toFixed(4)) : null,
          outputPer1M: Number.isFinite(outPerTok) ? Number((outPerTok * 1_000_000).toFixed(4)) : null,
        };
      }
    }
  } else if (source === 'freellmapi') {
    const list = Array.isArray(parsed?.models) ? parsed.models : (Array.isArray(parsed) ? parsed : []);
    for (const item of list) {
      const id = String(item?.id || item?.model || '').trim();
      if (!id) continue;
      models[id] = {
        contextWindow: Number.isFinite(Number(item?.contextWindow ?? item?.context_length))
          ? Number(item.contextWindow ?? item.context_length)
          : null,
        inputPer1M: Number.isFinite(Number(item?.inputPer1M)) ? Number(item.inputPer1M) : 0,
        outputPer1M: Number.isFinite(Number(item?.outputPer1M)) ? Number(item.outputPer1M) : 0,
      };
    }
  }
  return models;
}

/**
 * Import a local catalog JSON string and return normalized model metadata
 * plus its `catalogProvenance` envelope.
 */
export function importCatalogJson({
  source,
  rawJson,
  fetchedAt = new Date().toISOString(),
  signatureBase64 = '',
  publicKeyPem = '',
} = {}) {
  const cleanSource = String(source || '').trim().toLowerCase();
  if (!['freellmapi', 'openrouter', 'litellm'].includes(cleanSource)) {
    throw new Error(`Unsupported catalog source "${source}"`);
  }
  const rawContent = String(rawJson || '');
  const parsed = JSON.parse(rawContent);
  const sha256 = sha256Hex(rawContent);
  const signatureStatus = verifyDetachedSignature({ rawContent, signatureBase64, publicKeyPem });
  const models = normalizeModelsFromSource(cleanSource, parsed);

  return {
    models,
    modelCount: Object.keys(models).length,
    catalogProvenance: {
      source: cleanSource,
      fetchedAt,
      sha256,
      signatureStatus,
    },
  };
}

/**
 * Evaluate catalog freshness and hash integrity for `--check`.
 */
export function checkCatalogProvenance(provenance, {
  expectedSha256 = '',
  maxAgeMs = 14 * 86_400_000,
  nowMs = Date.now(),
} = {}) {
  const warnings = [];
  if (!provenance || typeof provenance !== 'object') {
    return { ok: true, warnings };
  }
  if (provenance.signatureStatus === 'invalid_signature') {
    warnings.push(`Catalog "${provenance.source || 'unknown'}" has an invalid detached signature`);
  }
  if (expectedSha256 && provenance.sha256 && expectedSha256 !== provenance.sha256) {
    warnings.push(`Catalog "${provenance.source || 'unknown'}" sha256 mismatch (expected ${expectedSha256.slice(0, 12)}…, got ${provenance.sha256.slice(0, 12)}…)`);
  }
  const fetchedMs = Date.parse(provenance.fetchedAt || '');
  if (Number.isFinite(fetchedMs) && nowMs - fetchedMs > maxAgeMs) {
    const days = Math.floor((nowMs - fetchedMs) / 86_400_000);
    warnings.push(`Catalog "${provenance.source || 'unknown'}" is stale (${days}d old)`);
  }
  return { ok: warnings.length === 0, warnings };
}
