// D1 helpers. Free-tier note: a Worker invocation may run only ~50 D1 queries, so cron code
// builds prepared statements and sends them with ONE db.batch() per PNR.

export const HOUR_MS = 60 * 60 * 1000;
export const num = (value, fallback) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const monthKey = (now) => new Date(now).toISOString().slice(0, 7);
export const hourKey = (now) => new Date(now).toISOString().slice(0, 13);

// ---- API usage ----
// Two data sources, each with its own budget:
//   rapid    -> counted per calendar month (row key "2026-12"), limit MONTHLY_API_LIMIT
//   irctcdev -> free credits are a one-time signup bonus, so counted in total (row key "irctcdev-total")
export const IRCTCDEV_KEY = 'irctcdev-total';

export async function getUsage(db, now) {
  const rapidKey = monthKey(now);
  const { results } = await db
    .prepare('SELECT month, calls, remaining FROM api_usage WHERE month IN (?, ?)')
    .bind(rapidKey, IRCTCDEV_KEY)
    .all();
  const by = new Map(results.map((r) => [r.month, r]));
  return {
    rapid: { key: rapidKey, calls: by.get(rapidKey)?.calls ?? 0, remaining: by.get(rapidKey)?.remaining ?? null },
    irctcdev: { key: IRCTCDEV_KEY, calls: by.get(IRCTCDEV_KEY)?.calls ?? 0, remaining: null },
  };
}

// `cost` = how many quota units this call used (1 call for RapidAPI, N credits for irctc.dev).
export function bumpUsageStmt(db, key, remaining, cost = 1) {
  return db
    .prepare(
      `INSERT INTO api_usage (month, calls, remaining) VALUES (?, ?, ?)
       ON CONFLICT(month) DO UPDATE SET calls = calls + excluded.calls, remaining = COALESCE(excluded.remaining, remaining)`,
    )
    .bind(key, cost, remaining);
}

// ---- Cache ----
export async function cacheGet(db, pnr) {
  return db.prepare('SELECT fetched_at, snapshot FROM pnr_cache WHERE pnr = ?').bind(pnr).first();
}

export async function cacheGetFresh(db, minFetchedAt) {
  const { results } = await db
    .prepare('SELECT pnr, fetched_at, snapshot FROM pnr_cache WHERE fetched_at >= ?')
    .bind(minFetchedAt)
    .all();
  return new Map(results.map((r) => [r.pnr, r]));
}

export function cacheSetStmt(db, pnr, fetchedAt, snapshot) {
  return db
    .prepare('INSERT OR REPLACE INTO pnr_cache (pnr, fetched_at, snapshot) VALUES (?, ?, ?)')
    .bind(pnr, fetchedAt, JSON.stringify(snapshot));
}

// ---- Per-chat lookup limiter (protects the shared API quota from spam) ----
export async function consumeLookup(db, chatId, hour, limit) {
  const row = await db
    .prepare(
      `INSERT INTO lookups (chat_id, hour, count) VALUES (?, ?, 1)
       ON CONFLICT(chat_id, hour) DO UPDATE SET count = count + 1
       RETURNING count`,
    )
    .bind(chatId, hour)
    .first();
  return row.count <= limit;
}

// ---- Subscriptions ----
export async function getSub(db, chatId, pnr) {
  return db.prepare('SELECT * FROM subscriptions WHERE chat_id = ? AND pnr = ?').bind(chatId, pnr).first();
}

export async function listSubs(db, chatId) {
  const { results } = await db
    .prepare('SELECT * FROM subscriptions WHERE chat_id = ? ORDER BY created_at ASC')
    .bind(chatId)
    .all();
  return results;
}

export async function upsertSub(db, { chatId, pnr, intervalHours, now, snapshot }) {
  await db
    .prepare(
      `INSERT INTO subscriptions (chat_id, pnr, interval_hours, last_checked_at, last_snapshot, journey_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chat_id, pnr) DO UPDATE SET
         interval_hours = excluded.interval_hours,
         last_checked_at = excluded.last_checked_at,
         last_snapshot = excluded.last_snapshot,
         journey_at = excluded.journey_at`,
    )
    .bind(chatId, pnr, intervalHours, now, JSON.stringify(snapshot), snapshot.journeyAt ?? null, now)
    .run();
}

export async function setInterval_(db, chatId, pnr, hours) {
  const r = await db
    .prepare('UPDATE subscriptions SET interval_hours = ? WHERE chat_id = ? AND pnr = ?')
    .bind(hours, chatId, pnr)
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

export async function removeSub(db, chatId, pnr) {
  const r = await db.prepare('DELETE FROM subscriptions WHERE chat_id = ? AND pnr = ?').bind(chatId, pnr).run();
  return (r.meta?.changes ?? 0) > 0;
}

export async function removeAllForChat(db, chatId) {
  const r = await db.prepare('DELETE FROM subscriptions WHERE chat_id = ?').bind(chatId).run();
  return r.meta?.changes ?? 0;
}

// Subscriptions whose own interval has elapsed. 30 min tolerance because cron fires hourly.
export const DUE_TOLERANCE_MS = 30 * 60 * 1000;
export async function dueSubs(db, now) {
  const { results } = await db
    .prepare(
      `SELECT * FROM subscriptions
       WHERE last_checked_at IS NULL OR (? - last_checked_at) >= (interval_hours * 3600000 - ?)
       ORDER BY CASE WHEN journey_at IS NULL THEN 1 ELSE 0 END, journey_at ASC`,
    )
    .bind(now, DUE_TOLERANCE_MS)
    .all();
  return results;
}

export const updateAfterCheckStmt = (db, id, now, snapshot) =>
  db
    .prepare('UPDATE subscriptions SET last_checked_at = ?, last_snapshot = ?, journey_at = ? WHERE id = ?')
    .bind(now, JSON.stringify(snapshot), snapshot.journeyAt ?? null, id);

export const touchCheckedStmt = (db, id, now) =>
  db.prepare('UPDATE subscriptions SET last_checked_at = ? WHERE id = ?').bind(now, id);

export const deleteSubStmt = (db, id) => db.prepare('DELETE FROM subscriptions WHERE id = ?').bind(id);
export const deleteChatStmt = (db, chatId) => db.prepare('DELETE FROM subscriptions WHERE chat_id = ?').bind(chatId);
export const deletePnrStmt = (db, pnr) => db.prepare('DELETE FROM subscriptions WHERE pnr = ?').bind(pnr);

// Housekeeping, run at the start of every cron.
export function purgeStmts(db, now) {
  return [
    db.prepare('DELETE FROM subscriptions WHERE journey_at IS NOT NULL AND journey_at < ?').bind(now - 12 * HOUR_MS),
    db.prepare('DELETE FROM lookups WHERE hour < ?').bind(hourKey(now - HOUR_MS)),
    db.prepare('DELETE FROM pnr_cache WHERE fetched_at < ?').bind(now - 24 * HOUR_MS),
  ];
}
