-- One row per (Telegram chat, PNR) being tracked.
CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  pnr TEXT NOT NULL,
  interval_hours INTEGER NOT NULL DEFAULT 3,
  last_checked_at INTEGER,          -- epoch ms
  last_snapshot TEXT,               -- JSON of the last status we told the user about
  journey_at INTEGER,               -- epoch ms of the journey date (used for auto-stop)
  created_at INTEGER NOT NULL,
  UNIQUE (chat_id, pnr)
);
CREATE INDEX IF NOT EXISTS idx_subs_chat ON subscriptions (chat_id);
CREATE INDEX IF NOT EXISTS idx_subs_pnr ON subscriptions (pnr);

-- Short-lived cache so many users tracking the same PNR cost one API call.
-- Holds only the normalized status (no passenger names are ever stored).
CREATE TABLE IF NOT EXISTS pnr_cache (
  pnr TEXT PRIMARY KEY,
  fetched_at INTEGER NOT NULL,
  snapshot TEXT NOT NULL
);

-- Per-chat lookup counter per hour: stops one person from draining the shared API quota.
CREATE TABLE IF NOT EXISTS lookups (
  chat_id TEXT NOT NULL,
  hour TEXT NOT NULL,               -- e.g. 2026-12-07T14
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, hour)
);

-- API usage per month, so we never blow through the free quota.
CREATE TABLE IF NOT EXISTS api_usage (
  month TEXT PRIMARY KEY,           -- e.g. 2026-12
  calls INTEGER NOT NULL DEFAULT 0,
  remaining INTEGER                 -- last x-ratelimit-requests-remaining header seen
);
