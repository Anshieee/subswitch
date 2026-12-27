import { resolveRoute } from './router.mjs';
import { evaluatePolicy, computePolicyHash } from './policy.mjs';
import { safeCredentialId } from './config.mjs';

/**
 * Compute target capabilities merged from global config and channel-level overrides.
 */
function getMergedCapabilities(config, lane, rawModel) {
  const globalCaps = config?.modelCapabilities && typeof config.modelCapabilities === 'object' ? config.modelCapabilities : {};
  const laneCaps = lane?.modelCapabilities && typeof lane.modelCapabilities === 'object' ? lane.modelCapabilities : {};
  const colon = String(rawModel || '').indexOf(':');
  const upstreamModel = colon > 0 ? String(rawModel).slice(colon + 1) : String(rawModel || '');
  return {
    ...(globalCaps[rawModel] || {}),
    ...(globalCaps[upstreamModel] || {}),
    ...(laneCaps[rawModel] || {}),
    ...(laneCaps[upstreamModel] || {}),
  };
}

/**
 * Compute channel context floor (Math.min across targets, or null if any target is unknown).
 */
function computeChannelContextFloor(config, lane) {
  if (Number.isFinite(Number(lane?.contextFloor)) && Number(lane.contextFloor) > 0) {
    return Math.round(Number(lane.contextFloor));
  }
  const models = Array.isArray(lane?.models) ? lane.models : [];
  if (models.length === 0) return null;
  let floor = Infinity;
  for (const m of models) {
    const win = Number(getMergedCapabilities(config, lane, m)?.contextWindow);
    if (!Number.isFinite(win) || win <= 0) return null;
    if (win < floor) floor = win;
  }
  return Number.isFinite(floor) ? Math.round(floor) : null;
}

/**
 * Evaluate decisionMatch strictly from a captured record's decision.inputs snapshot
 * without consulting live server state.
 */
function evaluateDecisionFromInputs(decision) {
  if (!decision || typeof decision !== 'object') return true;
  const inputs = decision.inputs && typeof decision.inputs === 'object' ? decision.inputs : null;
  if (!inputs) return true;

  const expectedModel = decision.selected?.model ? String(decision.selected.model) : null;
  const expectedStrategy = decision.strategy ? String(decision.strategy) : null;
  const recordedStrategy = inputs.strategy?.name ? String(inputs.strategy.name) : null;
  const strategyMatch = !expectedStrategy || !recordedStrategy || expectedStrategy === recordedStrategy;

  const cooldowns = Array.isArray(inputs.cooldowns) ? inputs.cooldowns : [];
  const coolingModels = new Set();
  for (const cd of cooldowns) {
    const parts = String(cd?.key || '').split('|');
    if (parts.length >= 2 && (Number(cd?.remainingSeconds) || 0) > 0) {
      coolingModels.add(parts[1]);
    }
  }

  const candidates = Array.isArray(inputs.candidates) ? inputs.candidates : [];
  let replayedModel = null;
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue;
    const status = String(c.status || '').toLowerCase();
    const skipped = Boolean(c.skipReason) || (status && status !== 'eligible' && status !== 'ready');
    if (skipped) continue;
    const modelName = String(c.model || '');
    const qualified = c.provider && modelName && !modelName.includes(':') ? `${c.provider}:${modelName}` : modelName;
    if (coolingModels.has(modelName) || coolingModels.has(qualified)) continue;
    replayedModel = modelName;
    break;
  }

  const modelMatch = !expectedModel || replayedModel === expectedModel;
  const cooldownsValid = Array.isArray(inputs.cooldowns);
  return Boolean(modelMatch && strategyMatch && cooldownsValid);
}

function toFiniteNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function round6(n) {
  return Number(Number(n || 0).toFixed(6));
}

function fmtUsd(n) {
  const num = Number(n);
  return Number.isFinite(num) ? `$${num.toFixed(6)}` : '$0.000000';
}

function percentileNearestRank(sorted, p) {
  if (!Array.isArray(sorted) || sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function collectEvidenceFromRecords(records = []) {
  const timestamps = [];
  const strategies = new Set();
  const credentials = new Set();
  const providers = new Set();

  let attemptCostUsd = 0;
  let abandonedAttemptCostUsd = 0;
  let failedAttemptCostUsd = 0;
  let chainTotalCostUsd = 0;
  let baselineCostUsd = 0;
  let baselineRecordedCount = 0;
  let successCount = 0;

  let failoverCount = 0;
  let cprEvaluated = 0;
  let cprPreserved = 0;
  let cprDegraded = 0;
  const cloValuesMs = [];

  let cascadeTotal = 0;
  let cascadeEscalated = 0;
  let cascadeAccepted = 0;
  let cascadeRejected = 0;

  let hedgeTotal = 0;
  let hedgePrimaryWins = 0;
  let hedgeHedgeWins = 0;
  let hedgeBothFail = 0;
  let hedgePolicyBlocked = 0;

  let diversityWarnings = 0;
  let minDiversityScore = null;
  let durabilityLatchTrips = 0;

  for (const rec of records) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;

    const ts = String(rec.ts || rec.timestamp || '').trim();
    if (ts) timestamps.push(ts);

    const strategy = String(rec.decision?.strategy || rec.decision?.inputs?.strategy?.name || rec.strategy || '').trim();
    if (strategy) strategies.add(strategy);

    const prov = String(rec.provider || rec.decision?.selected?.provider || '').trim();
    if (prov) providers.add(prov);

    const rawCred = rec.credentialId ?? rec.decision?.selected?.credentialId ?? rec.decision?.inputs?.credentialId ?? '';
    if (rawCred !== null && rawCred !== undefined && String(rawCred).trim() !== '') {
      credentials.add(safeCredentialId(rawCred));
    }

    const cb = rec.costBreakdown && typeof rec.costBreakdown === 'object' ? rec.costBreakdown : {};
    const att = toFiniteNumber(cb.attemptCostUsd ?? rec.attemptCostUsd);
    const abn = toFiniteNumber(cb.abandonedAttemptCostUsd ?? rec.abandonedAttemptCostUsd);
    const fail = toFiniteNumber(cb.failedAttemptCostUsd ?? rec.failedAttemptCostUsd);
    const chain = toFiniteNumber(cb.chainTotalCostUsd ?? rec.chainTotalCostUsd ?? att);
    const base = toFiniteNumber(rec.baselineCostUsd ?? cb.baselineCostUsd);
    if (att !== null && att >= 0) attemptCostUsd += att;
    if (abn !== null && abn >= 0) abandonedAttemptCostUsd += abn;
    if (fail !== null && fail >= 0) failedAttemptCostUsd += fail;
    if (chain !== null && chain >= 0) chainTotalCostUsd += chain;
    if (base !== null && base >= 0) {
      baselineCostUsd += base;
      baselineRecordedCount += 1;
    }

    const status = Number(rec.status ?? rec.statusCode ?? 200);
    const ok = rec.ok !== undefined ? Boolean(rec.ok) : (status >= 200 && status < 400);
    if (ok) successCount += 1;

    const isFailover = Boolean(
      rec.failover === true ||
      rec.type === 'failover' ||
      (Number(rec.attemptCount || 0) > 1) ||
      (Array.isArray(rec.skippedReasons) && rec.skippedReasons.length > 0)
    );
    if (isFailover) failoverCount += 1;

    const cprOutcome = String(rec.cpr_outcome ?? rec.cprOutcome ?? rec.continuity?.outcome ?? '').trim().toLowerCase();
    if (cprOutcome === 'preserved') {
      cprEvaluated += 1;
      cprPreserved += 1;
    } else if (cprOutcome === 'degraded') {
      cprEvaluated += 1;
      cprDegraded += 1;
    }

    const cloMs = toFiniteNumber(
      rec.cloMs ??
      rec.continuityLatencyOverheadMs ??
      rec.continuity?.latencyOverheadMs ??
      cb.latencyOverheadMs
    );
    if (cloMs !== null && cloMs >= 0) cloValuesMs.push(cloMs);

    const cas = rec.cascade && typeof rec.cascade === 'object'
      ? rec.cascade
      : (rec.decision?.cascade && typeof rec.decision.cascade === 'object' ? rec.decision.cascade : null);
    if (cas) {
      cascadeTotal += 1;
      if (cas.escalated) cascadeEscalated += 1;
      const outcome = String(cas.outcome || '').toLowerCase();
      if (outcome === 'accepted' || outcome === 'escalated') cascadeAccepted += 1;
      else if (outcome === 'rejected' || outcome === 'denied') cascadeRejected += 1;
    }

    const hdg = rec.hedge && typeof rec.hedge === 'object'
      ? rec.hedge
      : (rec.decision?.hedge && typeof rec.decision.hedge === 'object' ? rec.decision.hedge : null);
    if (hdg) {
      hedgeTotal += 1;
      const winner = String(hdg.winner || hdg.outcome || '').toLowerCase();
      if (winner === 'primary') hedgePrimaryWins += 1;
      else if (winner === 'hedge' || winner === 'secondary') hedgeHedgeWins += 1;
      else if (winner === 'both_fail' || winner === 'failed') hedgeBothFail += 1;
      if (hdg.policyBlocked === true || winner === 'policy_blocked') hedgePolicyBlocked += 1;
    }

    const div = rec.decision?.inputs?.diversity || rec.diversity || null;
    if (div && typeof div === 'object') {
      const wCount = Array.isArray(div.warnings) ? div.warnings.length : (toFiniteNumber(div.warningCount) || 0);
      diversityWarnings += wCount;
      const score = toFiniteNumber(div.score);
      if (score !== null && (minDiversityScore === null || score < minDiversityScore)) {
        minDiversityScore = score;
      }
    }

    if (
      rec.durabilityLatch === true ||
      rec.durability?.tripped === true ||
      rec.decision?.inputs?.durabilityLatch === true
    ) {
      durabilityLatchTrips += 1;
    }
  }

  timestamps.sort();
  cloValuesMs.sort((a, b) => a - b);
  const cloTotalMs = cloValuesMs.reduce((sum, v) => sum + v, 0);

  return {
    windowStart: timestamps.length > 0 ? timestamps[0] : null,
    windowEnd: timestamps.length > 0 ? timestamps[timestamps.length - 1] : null,
    strategies: Array.from(strategies).sort(),
    providers: Array.from(providers).sort(),
    credentials: Array.from(credentials).sort(),
    cost: {
      attemptCostUsd: round6(attemptCostUsd),
      abandonedAttemptCostUsd: round6(abandonedAttemptCostUsd),
      failedAttemptCostUsd: round6(failedAttemptCostUsd),
      chainTotalCostUsd: round6(chainTotalCostUsd),
      baselineCostUsd: baselineRecordedCount > 0 ? round6(baselineCostUsd) : null,
      baselineRecordedCount,
      successCount,
      costPerSuccessUsd: successCount > 0 ? round6(chainTotalCostUsd / successCount) : null,
    },
    outcome: {
      failoverCount,
      cpr: {
        evaluated: cprEvaluated,
        preserved: cprPreserved,
        degraded: cprDegraded,
        rate: cprEvaluated > 0 ? Number((cprPreserved / cprEvaluated).toFixed(4)) : null,
      },
      clo: {
        samples: cloValuesMs.length,
        medianMs: percentileNearestRank(cloValuesMs, 50),
        p95Ms: percentileNearestRank(cloValuesMs, 95),
        totalMs: Number(cloTotalMs.toFixed(2)),
      },
      cascade: {
        total: cascadeTotal,
        escalated: cascadeEscalated,
        accepted: cascadeAccepted,
        rejected: cascadeRejected,
      },
      hedge: {
        total: hedgeTotal,
        primaryWins: hedgePrimaryWins,
        hedgeWins: hedgeHedgeWins,
        bothFail: hedgeBothFail,
        policyBlocked: hedgePolicyBlocked,
      },
    },
    integrity: {
      diversityWarnings,
      minDiversityScore,
      durabilityLatchTrips,
    },
  };
}

/**
 * Offline replay of captured JSONL request records against a SUB/SWITCH config.
 * Makes zero network calls and never mutates config/state.
 *
 * Accepts lines from `LOG_FORMAT=jsonl`, Monitor Export JSONL, or synthetic fixtures:
 * `{ path?, pathLaneId?, headers?, body?, requestBody?, channel?, expectedChannel?, requestId?, decision? }`
 */
export function replayJsonlRecords(config, jsonlText, { bypassedModels = new Set(), policy = null } = {}) {
  const lines = String(jsonlText || '').split(/\r?\n/);
  const results = [];
  const parsedRecords = [];
  let matched = 0;
  let mismatched = 0;
  let skippedInvalid = 0;
  let policyPassed = 0;
  let policyWarned = 0;
  let policyFailed = 0;
  let estimatedCostDeltaUsd = 0;
  const violatedCounts = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let rec;
    try {
      rec = JSON.parse(raw);
    } catch {
      skippedInvalid += 1;
      continue;
    }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      skippedInvalid += 1;
      continue;
    }
    parsedRecords.push(rec);

    const routePath = String(rec.path || '');
    const pathMatch = routePath.match(/^\/(?:v1\/)?lanes\/([^/]+)\/(?:chat\/completions|messages|responses)$/);
    const pathLaneId = pathMatch
      ? decodeURIComponent(pathMatch[1])
      : String(rec.pathLaneId || '');
    const body = (rec.body && typeof rec.body === 'object')
      ? rec.body
      : (rec.requestBody && typeof rec.requestBody === 'object' ? rec.requestBody : {});
    const headers = (rec.headers && typeof rec.headers === 'object') ? rec.headers : {};
    const expectedChannel = String(rec.expectedChannel || rec.channel || rec.lane || '').trim() || null;

    const route = resolveRoute(
      config,
      { pathLaneId, headers, body },
      {
        buildCandidateChain: (ch, reqCaps) => {
          const outputMargin = Math.max(0, Number(body.max_completion_tokens ?? body.max_tokens ?? 0) || 0);
          const totalEstimated = (reqCaps?.estimatedTokens || 0) + outputMargin;
          return (ch.models || []).map((m, idx) => {
            const caps = getMergedCapabilities(config, ch, m);
            const win = Number(caps?.contextWindow);
            const contextSkipped = Number.isFinite(win) && win > 0 && totalEstimated > win;
            const bypassed = bypassedModels.has(m);
            const compatible =
              !contextSkipped &&
              !(reqCaps?.requiresTools && caps.supportsTools === false) &&
              !(reqCaps?.requiresJson && caps.supportsJson === false);
            return {
              index: idx,
              model: m,
              bypassed,
              contextSkipped,
              compatible,
              contextWindow: Number.isFinite(win) && win > 0 ? win : null,
            };
          });
        },
      }
    );

    const selectedId = route.selectedChannel ? route.selectedChannel.id : null;
    const channelMatch = expectedChannel ? selectedId === expectedChannel : true;
    const decisionMatch = evaluateDecisionFromInputs(rec.decision);
    const policyEval = policy
      ? evaluatePolicy(policy, {
          decision: rec.decision || {},
          provider: rec.provider || rec.decision?.selected?.provider || '',
          requestCostUsd: rec.costBreakdown?.chainTotalCostUsd ?? rec.costBreakdown?.attemptCostUsd ?? rec.decision?.inputs?.requestCostUsd,
          costBreakdown: rec.costBreakdown,
          baselineCostUsd: rec.baselineCostUsd,
          abandonedAttemptCostUsd: rec.abandonedAttemptCostUsd,
          attemptCostUsdTotal: rec.attemptCostUsdTotal,
          diversity: rec.decision?.inputs?.diversity || null,
          region: rec.region || rec.decision?.inputs?.region || '',
        })
      : null;
    const policyMatch = policyEval ? policyEval.ok : true;
    const policyViolations = policyEval ? policyEval.violations : [];
    const policyWarnings = policyEval ? policyEval.warnings : [];
    if (policyEval) {
      if (!policyEval.ok) {
        policyFailed += 1;
        const cUsd = Number(rec.costBreakdown?.chainTotalCostUsd ?? rec.costBreakdown?.attemptCostUsd ?? 0);
        if (Number.isFinite(cUsd) && cUsd > 0) estimatedCostDeltaUsd -= cUsd;
        for (const v of policyViolations) violatedCounts.set(v.id, (violatedCounts.get(v.id) || 0) + 1);
      } else if (policyWarnings.length > 0) {
        policyWarned += 1;
        for (const w of policyWarnings) violatedCounts.set(w.id, (violatedCounts.get(w.id) || 0) + 1);
      } else {
        policyPassed += 1;
      }
    }
    if (channelMatch && decisionMatch && policyMatch) matched += 1;
    else mismatched += 1;

    const firstReady = (route.candidateChain || []).find((c) => !c.bypassed && c.compatible) || null;
    results.push({
      line: i + 1,
      requestId: rec.requestId || null,
      channel: selectedId,
      matchedBy: route.matchedBy,
      expectedChannel,
      channelMatch,
      decisionMatch,
      policyMatch,
      policyViolations,
      policyWarnings,
      contextFloor: route.selectedChannel ? computeChannelContextFloor(config, route.selectedChannel) : null,
      firstReadyCandidate: firstReady ? firstReady.model : null,
      capabilities: route.capabilities,
      candidateChain: route.candidateChain,
    });
  }

  const topViolatedRules = Array.from(violatedCounts.entries())
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
    .slice(0, 5);
  const evidence = collectEvidenceFromRecords(parsedRecords);
  return {
    total: results.length,
    matched,
    mismatched,
    skippedInvalid,
    policyPassed,
    policyWarned,
    policyFailed,
    topViolatedRules,
    estimatedCostDeltaUsd: round6(estimatedCostDeltaUsd),
    evidence,
    results,
  };
}

/**
 * Generate a deterministic, offline-reproducible Markdown evidence scorecard
 * from a replayJsonlRecords() summary. Makes zero network calls and uses no
 * wall-clock time or randomness so identical inputs always produce identical output.
 */
export function generateEvidenceReport(
  summary,
  { rawLines = null, jsonlText = null, policy = null, config = null, version = '3.9.0', inputFile = 'events.jsonl' } = {}
) {
  let evidence = summary?.evidence || null;
  if (!evidence) {
    const lines = Array.isArray(rawLines)
      ? rawLines
      : (typeof jsonlText === 'string' ? jsonlText.split(/\r?\n/) : []);
    const records = [];
    for (const line of lines) {
      const s = typeof line === 'string' ? line.trim() : '';
      if (!s) continue;
      try {
        const parsed = JSON.parse(s);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) records.push(parsed);
      } catch {
        // skip invalid lines
      }
    }
    evidence = collectEvidenceFromRecords(records);
  }

  const results = Array.isArray(summary?.results) ? summary.results : [];
  const total = Number(summary?.total ?? results.length);
  const matched = Number(summary?.matched ?? 0);
  const mismatched = Number(summary?.mismatched ?? 0);
  const skippedInvalid = Number(summary?.skippedInvalid ?? 0);
  const policyPassed = Number(summary?.policyPassed ?? 0);
  const policyWarned = Number(summary?.policyWarned ?? 0);
  const policyFailed = Number(summary?.policyFailed ?? 0);

  const channelMatches = results.filter((r) => r.channelMatch !== false).length;
  const decisionMatches = results.filter((r) => r.decisionMatch !== false).length;
  const policyMatches = results.filter((r) => r.policyMatch !== false).length;
  const gatePass = mismatched === 0 && policyFailed === 0;
  const policyHash = policy ? computePolicyHash(policy) : 'none';
  const windowLabel = evidence.windowStart && evidence.windowEnd
    ? `${evidence.windowStart} to ${evidence.windowEnd}`
    : (evidence.windowStart || 'n/a');
  const strategiesLabel = evidence.strategies.length > 0 ? evidence.strategies.join(', ') : 'n/a';
  const providersLabel = evidence.providers.length > 0 ? evidence.providers.join(', ') : 'n/a';
  const credsLabel = evidence.credentials.length > 0
    ? evidence.credentials.map((c) => safeCredentialId(c)).join(', ')
    : 'n/a';
  const topRules = Array.isArray(summary?.topViolatedRules) && summary.topViolatedRules.length > 0
    ? summary.topViolatedRules.map((x) => `\`${x.id}\` (${x.count})`).join(', ')
    : 'none';
  const cprRateLabel = evidence.outcome.cpr.rate !== null
    ? `${(evidence.outcome.cpr.rate * 100).toFixed(1)}%`
    : 'n/a';
  const cloMedianLabel = evidence.outcome.clo.medianMs !== null ? `${evidence.outcome.clo.medianMs} ms` : 'n/a';
  const cloP95Label = evidence.outcome.clo.p95Ms !== null ? `${evidence.outcome.clo.p95Ms} ms` : 'n/a';
  const costPerSuccessLabel = evidence.cost.costPerSuccessUsd !== null ? fmtUsd(evidence.cost.costPerSuccessUsd) : 'n/a';
  const baselineCostLabel = evidence.cost.baselineCostUsd !== null
    ? `${fmtUsd(evidence.cost.baselineCostUsd)} (${evidence.cost.baselineRecordedCount} record(s))`
    : 'n/a';
  const minDivLabel = evidence.integrity.minDiversityScore !== null ? String(evidence.integrity.minDiversityScore) : 'n/a';
  const laneCount = Array.isArray(config?.lanes) ? config.lanes.length : null;
  const replayCmdParts = [`node src/server.mjs --replay ${inputFile} --report`];
  if (policy) replayCmdParts.push('--policy <policy.json>');

  const md = [
    '# SUB/SWITCH Evidence Report',
    '',
    `> Deterministic offline scorecard generated by **SUB/SWITCH v${version}** — zero network calls, zero database, zero external oracle.`,
    '',
    '## 1. Run Metadata',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Version | \`v${version}\` |`,
    `| Input JSONL | \`${inputFile}\` |`,
    `| Valid / Invalid Records | ${total} / ${skippedInvalid} |`,
    `| Observed Window | ${windowLabel} |`,
    `| Policy Hash | \`${policyHash}\` |`,
    `| Strategies Observed | ${strategiesLabel} |`,
    `| Providers Observed | ${providersLabel} |`,
    `| Credential IDs (scrubbed) | ${credsLabel} |`,
    ...(laneCount !== null ? [`| Configured Lanes | ${laneCount} |`] : []),
    '',
    '## 2. Determinism & Replay Gate',
    '',
    '| Check | Result |',
    '| --- | --- |',
    `| Gate Verdict | **${gatePass ? 'PASS' : 'FAIL'}** |`,
    `| Matched / Mismatched | ${matched} / ${mismatched} |`,
    `| \`channelMatch\` | ${channelMatches} / ${total} |`,
    `| \`decisionMatch\` | ${decisionMatches} / ${total} |`,
    `| \`policyMatch\` | ${policyMatches} / ${total} |`,
    '',
    '## 3. Cost Evidence',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Chain Total Cost | ${fmtUsd(evidence.cost.chainTotalCostUsd)} |`,
    `| Attempt Cost | ${fmtUsd(evidence.cost.attemptCostUsd)} |`,
    `| Abandoned Attempt Cost (incl. pre-commit SSE) | ${fmtUsd(evidence.cost.abandonedAttemptCostUsd)} |`,
    `| Failed Attempt Cost | ${fmtUsd(evidence.cost.failedAttemptCostUsd)} |`,
    `| Baseline Cost | ${baselineCostLabel} |`,
    `| Policy Cost Delta (est.) | ${fmtUsd(summary?.estimatedCostDeltaUsd ?? 0)} |`,
    `| Cost per Successful Request | ${costPerSuccessLabel} (${evidence.cost.successCount} ok) |`,
    '',
    '## 4. Outcome Evidence',
    '',
    '| Signal | Value |',
    '| --- | --- |',
    `| Failover Requests | ${evidence.outcome.failoverCount} |`,
    `| Structural CPR | ${cprRateLabel} (${evidence.outcome.cpr.preserved} preserved, ${evidence.outcome.cpr.degraded} degraded, ${evidence.outcome.cpr.evaluated} evaluated) |`,
    `| CLO Median / p95 | ${cloMedianLabel} / ${cloP95Label} (${evidence.outcome.clo.samples} sample(s), total ${evidence.outcome.clo.totalMs} ms) |`,
    `| Cascade | ${evidence.outcome.cascade.total} total, ${evidence.outcome.cascade.escalated} escalated, ${evidence.outcome.cascade.accepted} accepted, ${evidence.outcome.cascade.rejected} rejected |`,
    `| Hedge | ${evidence.outcome.hedge.total} total, ${evidence.outcome.hedge.primaryWins} primary wins, ${evidence.outcome.hedge.hedgeWins} hedge wins, ${evidence.outcome.hedge.bothFail} both-fail, ${evidence.outcome.hedge.policyBlocked} policy-blocked |`,
    '',
    '## 5. Integrity & Capacity',
    '',
    '| Signal | Value |',
    '| --- | --- |',
    `| Diversity Warnings Observed | ${evidence.integrity.diversityWarnings} (min score: ${minDivLabel}) |`,
    `| Durability Latch Trips | ${evidence.integrity.durabilityLatchTrips} |`,
    `| Policy Gate Counts | pass=${policyPassed}, warn=${policyWarned}, violation=${policyFailed} |`,
    `| Top Policy Rules | ${topRules} |`,
    '',
    '## How to Reproduce',
    '',
    '```bash',
    replayCmdParts.join(' '),
    '```',
    '',
    '## Scope & Non-Claims',
    '',
    '- **Routing determinism only:** Offline replay verifies routing decisions (`channelMatch`, `decisionMatch`, `policyMatch`) against captured `decision.inputs` snapshots — not upstream LLM output bytes, which are inherently non-deterministic.',
    '- **Structural CPR is a proxy:** Continuity Preservation Rate (see `docs/continuity-heuristic.md`) measures salient token overlap (`cpr_score` vs. per-lane `cprThreshold`). It catches gross context resets and does **not** claim semantic equivalence or LLM-as-a-judge grading.',
    '- **Privacy hygiene:** Credential identifiers in this report are scrubbed via `safeCredentialId()`. Never paste raw API keys, prompts, or bearer tokens into shared reports.',
    '',
  ];
  return md.join('\n');
}
