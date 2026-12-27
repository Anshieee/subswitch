/**
 * SUB/SWITCH v3.7.0 — Opt-in, non-blocking Provider Status Monitor.
 *
 * Uses built-in fetch on a bounded background interval (default disabled).
 * Never blocks request routing; exposes normalized snapshots for `/api/health`
 * and `decision.inputs` so `--replay` remains offline-verifiable.
 */

export function normalizeStatusPayload(body) {
  const indicator = String(
    body?.status?.indicator ?? body?.indicator ?? body?.status ?? ''
  ).trim().toLowerCase();
  if (!indicator) return 'unknown';
  if (['none', 'operational', 'ok', 'healthy'].includes(indicator)) return 'operational';
  if (['minor', 'degraded', 'partial', 'partial_outage', 'maintenance'].includes(indicator)) return 'degraded';
  if (['major', 'critical', 'outage', 'major_outage', 'down'].includes(indicator)) return 'outage';
  return 'unknown';
}

export function createStatusMonitor({
  endpoints = {},
  enabled = false,
  intervalMs = 300_000,
  timeoutMs = 5_000,
  fetchImpl = globalThis.fetch,
  clock = () => Date.now(),
} = {}) {
  const state = new Map();
  let timer = null;

  async function pollOne(provider, url) {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), Math.max(500, Number(timeoutMs) || 5_000));
    try {
      const res = await fetchImpl(url, { signal: ac.signal });
      if (!res || !res.ok) {
        state.set(provider, { status: 'unknown', checkedAt: new Date(clock()).toISOString(), httpStatus: res?.status || 0 });
        return;
      }
      const data = await res.json().catch(() => ({}));
      state.set(provider, {
        status: normalizeStatusPayload(data),
        checkedAt: new Date(clock()).toISOString(),
        httpStatus: res.status,
      });
    } catch {
      state.set(provider, { status: 'unknown', checkedAt: new Date(clock()).toISOString(), httpStatus: 0 });
    } finally {
      clearTimeout(to);
    }
  }

  async function pollAll() {
    const jobs = [];
    for (const [provider, url] of Object.entries(endpoints || {})) {
      if (url && typeof url === 'string') jobs.push(pollOne(provider, url));
    }
    await Promise.allSettled(jobs);
    return getSnapshot();
  }

  function start() {
    if (!enabled || timer) return;
    void pollAll();
    timer = setInterval(() => { void pollAll(); }, Math.max(10_000, Number(intervalMs) || 300_000));
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function getSnapshot() {
    const out = {};
    for (const [k, v] of state.entries()) {
      out[k] = { ...v };
    }
    return out;
  }

  return { start, stop, pollAll, getSnapshot };
}
