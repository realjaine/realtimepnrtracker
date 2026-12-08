// Fetching a PNR status, with caching, a provider chain and hard budgets.
//
// Providers are tried in order. A provider is only used if its secret is set:
//   1. irctc.dev  (IRCTCDEV_KEY)   - 10,000 free credits, one-time
//   2. RapidAPI   (RAPIDAPI_KEY)   - ~100 calls per month on the free plan
// A definitive answer (invalid / flushed / not generated) stops the chain so we don't spend
// the second quota double-checking. Temporary trouble (down, out of budget, bad key) moves on.
import { bumpUsageStmt, cacheSetStmt, num } from './db.js';
import { normalizeIrctcDevResponse, normalizePnrResponse } from './pnr.js';

const RESERVE = 2; // never spend the last couple of RapidAPI calls
const DEFINITIVE = new Set(['invalid', 'flushed', 'not_generated']);

async function request(url, headers) {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json, res };
  } catch {
    return { status: 0, json: null, res: null };
  }
}

const providers = {
  irctcdev: {
    name: 'irctc.dev',
    enabled: (env) => Boolean(env.IRCTCDEV_KEY),
    cost: (env) => num(env.IRCTCDEV_CREDITS_PER_CALL, 1),
    overBudget(env, usage) {
      const limit = num(env.IRCTCDEV_CREDIT_LIMIT, 9000);
      return usage.irctcdev.calls + this.cost(env) > limit;
    },
    async call(env, pnr) {
      const base = env.IRCTCDEV_BASE || 'https://api.irctc.dev';
      const r = await request(`${base}/api/v1/pnr/${pnr}`, {
        'x-api-key': env.IRCTCDEV_KEY,
        accept: 'application/json',
      });
      return { status: r.status, json: r.json, remaining: null, normalize: normalizeIrctcDevResponse };
    },
    usageKey: (usage) => usage.irctcdev.key,
  },
  rapid: {
    name: 'RapidAPI',
    enabled: (env) => Boolean(env.RAPIDAPI_KEY && env.RAPIDAPI_HOST),
    cost: () => 1,
    overBudget(env, usage) {
      const limit = num(env.MONTHLY_API_LIMIT, 90);
      return usage.rapid.calls >= limit || (usage.rapid.remaining !== null && usage.rapid.remaining <= RESERVE);
    },
    async call(env, pnr) {
      const base = env.RAPIDAPI_BASE || `https://${env.RAPIDAPI_HOST}`;
      const r = await request(`${base}/getPNRStatus/${pnr}`, {
        'x-rapidapi-key': env.RAPIDAPI_KEY,
        'x-rapidapi-host': env.RAPIDAPI_HOST,
      });
      const header = parseInt(r.res?.headers.get('x-ratelimit-requests-remaining') ?? '', 10);
      return {
        status: r.status,
        json: r.json,
        remaining: Number.isFinite(header) ? header : null,
        normalize: normalizePnrResponse,
      };
    },
    usageKey: (usage) => usage.rapid.key,
  },
};

// Returns { result, statements, usedApi }.
//  result: { ok: true, snapshot, fromCache, fetchedAt, source } | { ok: false, reason, message? }
//  reasons: invalid | flushed | not_generated | unavailable | budget | config
// `usage` is mutated in memory so a cron run can track its own spending without extra queries.
// `statements` (usage bumps + cache write) must be executed by the caller with db.batch().
export async function lookupPnr(env, pnr, { now, maxAgeMs, usage, cached }) {
  if (cached && now - cached.fetched_at <= maxAgeMs) {
    return {
      result: { ok: true, snapshot: JSON.parse(cached.snapshot), fromCache: true, fetchedAt: cached.fetched_at },
      statements: [],
      usedApi: false,
    };
  }

  const statements = [];
  let usedApi = false;
  let lastReason = null;
  let sawBudget = false;

  for (const id of ['irctcdev', 'rapid']) {
    const provider = providers[id];
    if (!provider.enabled(env)) continue;

    if (provider.overBudget(env, usage)) {
      sawBudget = true;
      continue;
    }

    const api = await provider.call(env, pnr);
    usedApi = true;

    if (api.status === 0) {
      lastReason = 'unavailable';
      continue; // network trouble: nothing was spent, try the next source
    }

    // The request reached the provider, so it counts against that provider's quota.
    const cost = provider.cost(env);
    usage[id].calls += cost;
    if (api.remaining !== null) usage[id].remaining = api.remaining;
    statements.push(bumpUsageStmt(env.DB, provider.usageKey(usage), api.remaining, cost));

    if (api.status === 429 || api.status === 402) {
      sawBudget = true;
      continue;
    }
    if (api.status === 401 || api.status === 403) {
      console.error(`${provider.name} rejected the request (HTTP ${api.status}). Check its API key and plan.`);
      lastReason = 'config';
      continue;
    }
    if (api.status >= 500) {
      lastReason = 'unavailable';
      continue;
    }

    const normalized = api.normalize(api.json);
    if (normalized.ok) {
      statements.push(cacheSetStmt(env.DB, pnr, now, normalized.snapshot));
      return {
        result: { ok: true, snapshot: normalized.snapshot, fromCache: false, fetchedAt: now, source: provider.name },
        statements,
        usedApi,
      };
    }
    if (DEFINITIVE.has(normalized.reason)) return { result: normalized, statements, usedApi };
    lastReason = normalized.reason; // 'unavailable' (unrecognised answer): try the next source
  }

  const reason = lastReason ?? (sawBudget ? 'budget' : 'config');
  return { result: { ok: false, reason }, statements, usedApi };
}
