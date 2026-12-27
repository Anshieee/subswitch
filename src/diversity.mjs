/**
 * SUB/SWITCH v3.7.0 — Chain Diversity Audit (Integrity v1).
 *
 * Detects fragile failover chains that look redundant by model name but share
 * the same upstream host, credentialId, or vendor/model family.
 */
import { safeCredentialId } from './config.mjs';

function extractHost(baseUrl, providerType = '', provider = '') {
  const raw = String(baseUrl || '').trim();
  if (!raw) {
    const pt = String(providerType || '').toLowerCase();
    const p = String(provider || '').toLowerCase();
    if (pt === 'cloudflare' || p === 'cloudflare') return 'api.cloudflare.com';
    return 'unknown';
  }
  try {
    return new URL(raw).host.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

function inferVendor(provider, model) {
  const m = String(model || '').toLowerCase();
  const p = String(provider || '').toLowerCase();
  if (m.includes('gemini') || m.includes('gemma') || p === 'gemini') return 'google';
  if (m.includes('claude') || p === 'anthropic') return 'anthropic';
  if (m.includes('gpt') || m.includes('o1') || m.includes('o3') || m.includes('o4') || p === 'openai') return 'openai';
  if (m.includes('llama') || m.includes('meta/')) return 'meta';
  if (m.includes('qwen')) return 'alibaba';
  if (m.includes('mistral') || m.includes('ministral')) return 'mistral';
  if (m.includes('deepseek')) return 'deepseek';
  return p || 'unknown';
}

/**
 * Audit a lane's resolved target list for correlated failure domains.
 * Never throws or blocks startup; returns structured warnings and a 0..1 score.
 */
export function auditChainDiversity(targets = [], { laneId = '' } = {}) {
  const list = Array.isArray(targets) ? targets.filter(Boolean) : [];
  if (list.length === 0) {
    return {
      laneId,
      score: 0,
      targetCount: 0,
      uniqueHosts: [],
      uniqueCredentials: [],
      uniqueVendors: [],
      sharedDomains: [],
      warnings: ['No targets configured'],
    };
  }

  const hostMap = new Map();
  const credMap = new Map();
  const vendorMap = new Map();

  for (const t of list) {
    const label = `${t.provider || 'unknown'}:${t.model || 'unknown'}`;
    const host = extractHost(t.baseUrl, t.providerType, t.provider);
    if (!hostMap.has(host)) hostMap.set(host, []);
    hostMap.get(host).push(label);

    const vendor = inferVendor(t.provider, t.model);
    if (!vendorMap.has(vendor)) vendorMap.set(vendor, []);
    vendorMap.get(vendor).push(label);

    const creds = Array.isArray(t.credentials) && t.credentials.length > 0
      ? t.credentials
      : [{ id: t.credentialId || 'default' }];
    for (const c of creds) {
      const safeId = safeCredentialId(c?.id || 'default');
      const key = `${host}|${safeId}`;
      if (!credMap.has(key)) credMap.set(key, []);
      credMap.get(key).push(label);
    }
  }

  const sharedDomains = [];
  const warnings = [];
  let penalties = 0;

  for (const [host, members] of hostMap.entries()) {
    if (host !== 'unknown' && members.length > 1) {
      sharedDomains.push({ kind: 'host', value: host, targets: members });
      warnings.push(`Shared upstream host "${host}" across ${members.length} target(s): ${members.join(', ')}`);
      penalties += 0.25;
    }
  }

  for (const [credKey, members] of credMap.entries()) {
    const uniqueMembers = Array.from(new Set(members));
    const pipeIdx = credKey.indexOf('|');
    const host = pipeIdx >= 0 ? credKey.slice(0, pipeIdx) : 'unknown';
    const safeId = pipeIdx >= 0 ? credKey.slice(pipeIdx + 1) : credKey;
    if (host === 'unknown' && safeId === 'default') continue;
    if (uniqueMembers.length > 1) {
      sharedDomains.push({ kind: 'credentialId', value: safeId, targets: uniqueMembers });
      warnings.push(`Shared credential "${safeId}" across ${uniqueMembers.length} target(s): ${uniqueMembers.join(', ')}`);
      penalties += 0.25;
    }
  }

  if (list.length > 1 && vendorMap.size === 1) {
    const onlyVendor = Array.from(vendorMap.keys())[0];
    sharedDomains.push({ kind: 'vendor', value: onlyVendor, targets: list.map((t) => `${t.provider || 'unknown'}:${t.model || 'unknown'}`) });
    warnings.push(`Single-vendor chain ("${onlyVendor}") across all ${list.length} targets — correlated outage risk`);
    penalties += 0.3;
  }

  const score = Number(Math.max(0, Math.min(1, 1 - penalties)).toFixed(2));
  return {
    laneId,
    score,
    targetCount: list.length,
    uniqueHosts: Array.from(hostMap.keys()),
    uniqueCredentials: Array.from(new Set(Array.from(credMap.keys()).map((k) => k.split('|').slice(1).join('|')))),
    uniqueVendors: Array.from(vendorMap.keys()),
    sharedDomains,
    warnings,
  };
}
