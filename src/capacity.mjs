/**
 * SUB/SWITCH v3.6.0 — Zero-dependency per-key quota & capacity tracker.
 *
 * Tracks rolling 60-second (RPM / TPM) and UTC-day (RPD / TPD) counters keyed
 * strictly by safe, non-secret identifiers (e.g. "provider|model|k_1a2b3c4d").
 * All calculations are deterministic and take an explicit `nowMs` clock.
 */

const MINUTE_MS = 60_000;

export function utcDayKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function nextUtcResetIso(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
  return new Date(next).toISOString();
}

export function normalizeQuotaLimits(raw = {}) {
  const out = {};
  for (const field of ['rpm', 'rpd', 'tpm', 'tpd']) {
    const val = Number(raw?.[field]);
    out[field] = Number.isFinite(val) && val > 0 ? Math.floor(val) : null;
  }
  return out;
}

export function computeQuotaHeadroomScore(snapshot) {
  if (!snapshot || !snapshot.limits || !snapshot.remaining) return null;
  const ratios = [];
  for (const field of ['rpm', 'rpd', 'tpm', 'tpd']) {
    const limit = snapshot.limits[field];
    const rem = snapshot.remaining[field];
    if (Number.isFinite(limit) && limit > 0 && Number.isFinite(rem)) {
      ratios.push(Math.max(0, Math.min(1, rem / limit)));
    }
  }
  if (ratios.length === 0) return null;
  return Number(Math.min(...ratios).toFixed(4));
}

/**
 * Deterministically order candidate targets by remaining quota headroom (descending).
 * Targets with known positive headroom come first, unconfigured (`null`) targets keep
 * their relative order in the middle, and exhausted (`0`) targets sink to the end.
 */
export function orderTargetsByHeadroom(targets = [], getHeadroom = () => null) {
  if (!Array.isArray(targets) || targets.length <= 1) return Array.isArray(targets) ? [...targets] : [];
  const annotated = targets.map((target, idx) => {
    const raw = getHeadroom(target, idx);
    const score = (typeof raw === 'number' && Number.isFinite(raw)) ? Math.max(0, Math.min(1, raw)) : null;
    const bucket = score === null ? 1 : (score > 0 ? 0 : 2);
    return { target, idx, score, bucket };
  });
  annotated.sort((a, b) => {
    if (a.bucket !== b.bucket) return a.bucket - b.bucket;
    if (a.bucket === 0 && b.score !== a.score) return b.score - a.score;
    return a.idx - b.idx;
  });
  return annotated.map((x) => x.target);
}

export function createCapacityTracker({ clock = () => Date.now() } = {}) {
  const entries = new Map();

  function getOrCreate(key, nowMs) {
    const dayKey = utcDayKey(nowMs);
    let rec = entries.get(key);
    if (!rec) {
      rec = {
        dayKey,
        dayRequests: 0,
        dayTokens: 0,
        minuteEvents: [],
      };
      entries.set(key, rec);
      return rec;
    }
    if (rec.dayKey !== dayKey) {
      rec.dayKey = dayKey;
      rec.dayRequests = 0;
      rec.dayTokens = 0;
    }
    const cutoff = nowMs - MINUTE_MS;
    if (rec.minuteEvents.length > 0) {
      rec.minuteEvents = rec.minuteEvents.filter((ev) => ev.ts > cutoff);
    }
    return rec;
  }

  function recordUsage({ key, tokens = 0, requests = 1, nowMs = clock() } = {}) {
    if (!key) return null;
    const safeKey = String(key);
    const rec = getOrCreate(safeKey, nowMs);
    const reqDelta = Math.max(0, Math.floor(Number(requests) || 0));
    const tokDelta = Math.max(0, Math.floor(Number(tokens) || 0));
    rec.dayRequests += reqDelta;
    rec.dayTokens += tokDelta;
    if (reqDelta > 0 || tokDelta > 0) {
      rec.minuteEvents.push({ ts: nowMs, requests: reqDelta, tokens: tokDelta });
    }
    return getSnapshot(safeKey, { nowMs });
  }

  function getSnapshot(key, { limits: rawLimits = {}, nowMs = clock() } = {}) {
    const safeKey = String(key || '');
    const rec = getOrCreate(safeKey, nowMs);
    const limits = normalizeQuotaLimits(rawLimits);

    let minReq = 0;
    let minTok = 0;
    for (const ev of rec.minuteEvents) {
      minReq += ev.requests;
      minTok += ev.tokens;
    }

    const remaining = {
      rpm: limits.rpm !== null ? Math.max(0, limits.rpm - minReq) : null,
      rpd: limits.rpd !== null ? Math.max(0, limits.rpd - rec.dayRequests) : null,
      tpm: limits.tpm !== null ? Math.max(0, limits.tpm - minTok) : null,
      tpd: limits.tpd !== null ? Math.max(0, limits.tpd - rec.dayTokens) : null,
    };

    const snap = {
      key: safeKey,
      minute: { requests: minReq, tokens: minTok },
      day: { requests: rec.dayRequests, tokens: rec.dayTokens },
      limits,
      remaining,
      nextUtcResetAt: nextUtcResetIso(nowMs),
      exhausted: Object.values(remaining).some((v) => v === 0),
    };
    snap.headroom = computeQuotaHeadroomScore(snap);
    return snap;
  }

  function getSummary({ targets = [], nowMs = clock() } = {}) {
    const items = [];
    let reachable = 0;
    let exhausted = 0;
    for (const t of targets) {
      if (!t || !t.key) continue;
      const snap = getSnapshot(t.key, { limits: t.limits || {}, nowMs });
      const cooling = Boolean(t.cooling);
      const isExhausted = Boolean(snap.exhausted);
      if (isExhausted) exhausted += 1;
      if (!cooling && !isExhausted) reachable += 1;
      items.push({ ...snap, cooling });
    }
    return {
      listed: targets.length,
      reachable,
      exhausted,
      nextUtcResetAt: nextUtcResetIso(nowMs),
      items,
    };
  }

  function toJSON(nowMs = clock()) {
    const serialized = {};
    for (const key of entries.keys()) {
      const rec = getOrCreate(key, nowMs);
      serialized[key] = {
        dayKey: rec.dayKey,
        dayRequests: rec.dayRequests,
        dayTokens: rec.dayTokens,
        minuteEvents: rec.minuteEvents,
      };
    }
    return { version: 1, savedAt: new Date(nowMs).toISOString(), entries: serialized };
  }

  function loadJSON(data, nowMs = clock()) {
    if (!data || typeof data !== 'object' || !data.entries || typeof data.entries !== 'object') return 0;
    const today = utcDayKey(nowMs);
    const cutoff = nowMs - MINUTE_MS;
    let loaded = 0;
    for (const [key, rec] of Object.entries(data.entries)) {
      if (!rec || typeof rec !== 'object') continue;
      const sameDay = rec.dayKey === today;
      entries.set(key, {
        dayKey: today,
        dayRequests: sameDay ? Math.max(0, Math.floor(Number(rec.dayRequests) || 0)) : 0,
        dayTokens: sameDay ? Math.max(0, Math.floor(Number(rec.dayTokens) || 0)) : 0,
        minuteEvents: Array.isArray(rec.minuteEvents)
          ? rec.minuteEvents.filter((ev) => ev && Number(ev.ts) > cutoff)
          : [],
      });
      loaded += 1;
    }
    return loaded;
  }

  return {
    recordUsage,
    getSnapshot,
    getSummary,
    toJSON,
    loadJSON,
  };
}
