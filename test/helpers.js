// Test helpers: an in-memory D1 stand-in (node:sqlite) and a fake fetch for RapidAPI + Telegram.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function createFakeD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const stmt = (sql, params = []) => ({
    bind: (...p) => stmt(sql, p),
    async first() {
      return sqlite.prepare(sql).get(...params) ?? null;
    },
    async all() {
      return { results: sqlite.prepare(sql).all(...params) };
    },
    async run() {
      const r = sqlite.prepare(sql).run(...params);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  return {
    sqlite,
    prepare: (sql) => stmt(sql),
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

// Same shape as the real API response for a PNR (fake PNR number).
export function pnrPayload({ current = 'RAC/41', booking = 'WL/16', chart = 'Chart Not Prepared', coach = '', berth = 0, date = 'Dec 9, 2026 12:10:00 PM', passengers } = {}) {
  const list = passengers ?? [
    {
      passengerSerialNumber: 1,
      bookingStatus: booking.split('/')[0],
      bookingStatusDetails: booking,
      currentStatus: current.split('/')[0],
      currentStatusDetails: current,
      currentCoachId: coach,
      currentBerthNo: berth,
    },
  ];
  return {
    success: true,
    data: {
      pnrNumber: '1234567890',
      dateOfJourney: date,
      trainNumber: '12707',
      trainName: 'SAMPARK KRANTI',
      sourceStation: 'KRNT',
      destinationStation: 'GWL',
      boardingPoint: 'KRNT',
      reservationUpto: 'GWL',
      journeyClass: '3A',
      chartStatus: chart,
      passengerList: list,
    },
  };
}

// Same shape irctc.dev returns (fake PNR).
export function devPayload({ raw = 'RAC/31', chart = 'chart not prepared', date = 'Dec 9, 2026 12:10:00 PM', coach = null, seat = '31' } = {}) {
  return {
    success: true,
    data: {
      pnr: '1234567890',
      trainNumber: '12707',
      trainName: 'SAMPARK KRANTI',
      from: { code: 'KRNT', time: date },
      to: { code: 'GWL', time: 'Dec 10, 2026 1:20:00 PM' },
      journeyDate: date,
      class: '3A',
      quota: 'GN',
      chartStatus: chart,
      passengers: [{ number: 1, status: raw.split('/')[0], coach, seat, berth: 'N.A', raw }],
    },
    source: 'irctc-api',
  };
}

export function makeEnv(overrides = {}) {
  return {
    DB: createFakeD1(),
    BOT_TOKEN: 'test-token',
    RAPIDAPI_KEY: 'test-key',
    RAPIDAPI_HOST: 'host.test',
    WEBHOOK_SECRET: 'secret',
    MONTHLY_API_LIMIT: '50',
    MAX_PNRS_PER_CHAT: '3',
    ...overrides,
  };
}

// Installs a fake global fetch. Returns controls to script API answers and read sent Telegram messages.
export function installFakeFetch() {
  const state = {
    devCalls: [],
    devQueue: [],
    devDefault: null,
    apiCalls: [],
    messages: [],
    apiQueue: [],
    apiDefault: null,
    telegramStatus: () => 200,
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/api/v1/pnr/')) {
      state.devCalls.push(u.split('/').pop());
      const next = state.devQueue.length ? state.devQueue.shift() : state.devDefault;
      const { status = 200, body } = next ?? { status: 500, body: {} };
      return new Response(JSON.stringify(body), { status });
    }
    if (u.includes('/getPNRStatus/')) {
      state.apiCalls.push(u.split('/').pop());
      const next = state.apiQueue.length ? state.apiQueue.shift() : state.apiDefault;
      const { status = 200, body, remaining = '40' } = next ?? { body: { success: false, message: 'Invalid PNR Number' } };
      return new Response(JSON.stringify(body), { status, headers: { 'x-ratelimit-requests-remaining': String(remaining) } });
    }
    if (u.includes('/sendMessage')) {
      const payload = JSON.parse(init.body);
      const status = state.telegramStatus(payload);
      if (status === 200) state.messages.push(payload);
      return new Response(JSON.stringify({ ok: status === 200, description: status === 200 ? '' : 'Forbidden: bot was blocked by the user' }), { status });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  return { state, restore: () => (globalThis.fetch = realFetch) };
}

export const tgUpdate = (chatId, text, type = 'private') => ({ message: { text, chat: { id: chatId, type } } });
