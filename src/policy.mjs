/**
 * SUB/SWITCH v3.8.0 — Declarative Policy-as-Code evaluator.
 *
 * Pure, side-effect-free, zero external dependencies. Shared by `src/proxy.mjs`,
 * `--check`, and `src/replay.mjs` (`--replay --policy --json`).
 */
import crypto from 'node:crypto';
import { auditChainDiversity } from './diversity.mjs';

export const POLICY_MODES = Object.freeze(['warn', 'enforce']);

function stableStringify(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(',')}]`;
  const keys = Object.keys(val).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(val[k])}`).join(',')}}`;
}

export function normalizePolicyConfig(raw = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const mode = String(raw.mode || 'warn').trim().toLowerCase() === 'enforce' ? 'enforce' : 'warn';
  const rulesSrc = raw.rules && typeof raw.rules === 'object' && !Array.isArray(raw.rules) ? raw.rules : {};
  const toLowerArray = (arr) => Array.isArray(arr)
    ? Array.from(new Set(arr.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)))
    : null;
  const toNum = (v) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

  return {
    version: String(raw.version || '1'),
    mode,
    rules: {
      maxCostPerRequestUsd: toNum(rulesSrc.maxCostPerRequestUsd),
      maxFallbackCostMultiple: toNum(rulesSrc.maxFallbackCostMultiple),
      requireDiversity: Boolean(rulesSrc.requireDiversity),
      allowedProviders: toLowerArray(rulesSrc.allowedProviders),
      deniedProviders: toLowerArray(rulesSrc.deniedProviders),
      allowedRegions: toLowerArray(rulesSrc.allowedRegions),
      requireDeterministicCascadeOnly: Boolean(rulesSrc.requireDeterministicCascadeOnly),
      maxAbandonedCostRatio: toNum(rulesSrc.maxAbandonedCostRatio),
    },
  };
}

export function computePolicyHash(policy) {
  const norm = normalizePolicyConfig(policy);
  if (!norm) return null;
  return crypto.createHash('sha256').update(stableStringify(norm)).digest('hex').slice(0, 16);
}

export function validatePolicyConfig(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Policy must be a JSON object'] };
  }
  if (raw.mode !== undefined && !POLICY_MODES.includes(String(raw.mode).toLowerCase())) {
    errors.push(`Invalid policy.mode "${raw.mode}"; expected "warn" or "enforce"`);
  }
  const r = raw.rules;
  if (r !== undefined && (!r || typeof r !== 'object' || Array.isArray(r))) {
    errors.push('policy.rules must be a plain object');
  } else if (r) {
    for (const numKey of ['maxCostPerRequestUsd', 'maxFallbackCostMultiple', 'maxAbandonedCostRatio']) {
      if (r[numKey] !== undefined && r[numKey] !== null) {
        const n = Number(r[numKey]);
        if (!Number.isFinite(n) || n < 0) {
          errors.push(`policy.rules.${numKey} must be a non-negative number`);
        }
      }
    }
    if (r.maxAbandonedCostRatio !== undefined && r.maxAbandonedCostRatio !== null && Number(r.maxAbandonedCostRatio) > 1) {
      errors.push('policy.rules.maxAbandonedCostRatio must be between 0 and 1');
    }
    for (const arrKey of ['allowedProviders', 'deniedProviders', 'allowedRegions']) {
      if (r[arrKey] !== undefined && r[arrKey] !== null && !Array.isArray(r[arrKey])) {
        errors.push(`policy.rules.${arrKey} must be an array of strings`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Deterministically evaluate a normalized policy against a routing decision snapshot
 * and optional request/lane metadata.
 */
export function evaluatePolicy(rawPolicy, context = {}) {
  const policy = normalizePolicyConfig(rawPolicy);
  if (!policy) {
    return {
      policyVersion: null,
      policyHash: null,
      mode: 'warn',
      evaluatedRules: [],
      violations: [],
      warnings: [],
      ok: true,
    };
  }
  const policyHash = computePolicyHash(policy);
  const mode = policy.mode;
  const r = policy.rules;
  const evaluatedRules = [];
  const failResult = mode === 'enforce' ? 'fail' : 'warn';

  const decision = context.decision || {};
  const inputs = decision.inputs || {};
  const selectedProvider = String(
    context.provider || decision.selected?.provider || ''
  ).trim().toLowerCase();
  const selectedRegion = String(
    context.region || inputs.region || ''
  ).trim().toLowerCase();

  function record(id, passed, reason) {
    const result = passed ? 'pass' : failResult;
    evaluatedRules.push({ id, result, reason });
  }

  // 1. maxCostPerRequestUsd
  if (r.maxCostPerRequestUsd !== null) {
    const cost = Number(context.requestCostUsd ?? context.costBreakdown?.chainTotalCostUsd ?? context.costBreakdown?.attemptCostUsd);
    if (Number.isFinite(cost)) {
      const ok = cost <= r.maxCostPerRequestUsd;
      record(
        'maxCostPerRequestUsd',
        ok,
        ok
          ? `cost $${cost.toFixed(6)} <= $${r.maxCostPerRequestUsd}`
          : `cost $${cost.toFixed(6)} exceeds ceiling $${r.maxCostPerRequestUsd}`
      );
    } else {
      record('maxCostPerRequestUsd', true, 'cost unavailable; skipped');
    }
  }

  // 2. maxFallbackCostMultiple
  if (r.maxFallbackCostMultiple !== null) {
    const base = Number(context.baselineCostUsd);
    const reqCost = Number(context.requestCostUsd ?? context.costBreakdown?.attemptCostUsd);
    if (Number.isFinite(base) && base > 0 && Number.isFinite(reqCost)) {
      const mult = reqCost / base;
      const ok = mult <= r.maxFallbackCostMultiple;
      record(
        'maxFallbackCostMultiple',
        ok,
        ok
          ? `multiple ${mult.toFixed(2)}x <= ${r.maxFallbackCostMultiple}x`
          : `multiple ${mult.toFixed(2)}x exceeds ${r.maxFallbackCostMultiple}x`
      );
    } else {
      record('maxFallbackCostMultiple', true, 'baseline cost unavailable; skipped');
    }
  }

  // 3. requireDiversity
  if (r.requireDiversity) {
    let div = context.diversity || null;
    if (!div && Array.isArray(context.targets)) {
      div = auditChainDiversity(context.targets, { laneId: context.laneId || '' });
    }
    if (div) {
      const hasShared = Array.isArray(div.sharedDomains) && div.sharedDomains.length > 0;
      const ok = !hasShared;
      record(
        'requireDiversity',
        ok,
        ok
          ? 'chain has no shared host/credential/vendor domains'
          : `shared failure domain(s): ${div.warnings.slice(0, 2).join('; ')}`
      );
    } else {
      record('requireDiversity', true, 'diversity snapshot unavailable; skipped');
    }
  }

  // 4. allowedProviders
  if (Array.isArray(r.allowedProviders) && r.allowedProviders.length > 0) {
    if (selectedProvider) {
      const ok = r.allowedProviders.includes(selectedProvider);
      record(
        'allowedProviders',
        ok,
        ok
          ? `provider "${selectedProvider}" is allowed`
          : `provider "${selectedProvider}" not in allowedProviders`
      );
    } else {
      record('allowedProviders', true, 'provider unavailable; skipped');
    }
  }

  // 5. deniedProviders
  if (Array.isArray(r.deniedProviders) && r.deniedProviders.length > 0) {
    if (selectedProvider) {
      const ok = !r.deniedProviders.includes(selectedProvider);
      record(
        'deniedProviders',
        ok,
        ok
          ? `provider "${selectedProvider}" is not denied`
          : `provider "${selectedProvider}" is in deniedProviders`
      );
    } else {
      record('deniedProviders', true, 'provider unavailable; skipped');
    }
  }

  // 6. allowedRegions
  if (Array.isArray(r.allowedRegions) && r.allowedRegions.length > 0) {
    if (selectedRegion) {
      const ok = r.allowedRegions.includes(selectedRegion);
      record(
        'allowedRegions',
        ok,
        ok
          ? `region "${selectedRegion}" is allowed`
          : `region "${selectedRegion}" not in allowedRegions`
      );
    } else {
      record('allowedRegions', true, 'region metadata unavailable; skipped');
    }
  }

  // 7. requireDeterministicCascadeOnly
  if (r.requireDeterministicCascadeOnly) {
    const cascadeCfg = context.cascadeConfig || inputs.cascade || {};
    const usesNonDeterministic = Boolean(
      cascadeCfg.selfConsistency
      || cascadeCfg.judgeEnabled
      || cascadeCfg.judgeModel
      || cascadeCfg.oracleUrl
    );
    record(
      'requireDeterministicCascadeOnly',
      !usesNonDeterministic,
      usesNonDeterministic
        ? 'non-deterministic cascade mode (self-consistency/judge/oracle) is disallowed'
        : 'cascade uses deterministic validation only'
    );
  }

  // 8. maxAbandonedCostRatio
  if (r.maxAbandonedCostRatio !== null) {
    const abandoned = Number(context.abandonedAttemptCostUsd);
    const total = Number(context.attemptCostUsdTotal);
    if (Number.isFinite(abandoned) && Number.isFinite(total) && total > 0) {
      const ratio = abandoned / total;
      const ok = ratio <= r.maxAbandonedCostRatio;
      record(
        'maxAbandonedCostRatio',
        ok,
        ok
          ? `abandoned ratio ${ratio.toFixed(4)} <= ${r.maxAbandonedCostRatio}`
          : `abandoned ratio ${ratio.toFixed(4)} exceeds ${r.maxAbandonedCostRatio}`
      );
    } else {
      record('maxAbandonedCostRatio', true, 'abandoned cost ratio unavailable; skipped');
    }
  }

  const violations = evaluatedRules.filter((e) => e.result === 'fail');
  const warnings = evaluatedRules.filter((e) => e.result === 'warn');

  return {
    policyVersion: policy.version,
    policyHash,
    mode,
    evaluatedRules,
    violations,
    warnings,
    ok: violations.length === 0,
  };
}
