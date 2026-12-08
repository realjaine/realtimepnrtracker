import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { handleUpdate, parseCommand } from '../src/bot.js';
import { runCron } from '../src/cron.js';
import worker from '../src/index.js';
import { installFakeFetch, makeEnv, pnrPayload, tgUpdate } from './helpers.js';

const T0 = Date.UTC(2026, 11, 7, 9, 0); // 07 Dec 2026 14:30 IST
const HOUR = 3600 * 1000;
let env;
let net;

beforeEach(() => {
  env = makeEnv();
  net = installFakeFetch();
  net.state.apiDefault = { body: pnrPayload() };
});
afterEach(() => net.restore());

const say = (chat, text, now = T0) => handleUpdate(tgUpdate(chat, text), env, now);
const lastMessage = () => net.state.messages.at(-1)?.text ?? '';
const subs = () => env.DB.sqlite.prepare('SELECT * FROM subscriptions').all();

test('parseCommand', () => {
  assert.deepEqual(parseCommand('/track 1234567890 6'), { cmd: 'track', args: ['1234567890', '6'] });
  assert.deepEqual(parseCommand('/track@realtimepnrtracker_bot 1234567890'), { cmd: 'track', args: ['1234567890'] });
  assert.deepEqual(parseCommand('1234567890'), { cmd: 'track', args: ['1234567890'] });
  assert.equal(parseCommand('hello there').cmd, null);
});

test('/track stores a subscription and replies with the current status', async () => {
  await say(1, '/track 1234567890');
  assert.equal(subs().length, 1);
  assert.equal(subs()[0].interval_hours, 3);
  assert.match(lastMessage(), /RAC\/41/);
  assert.match(lastMessage(), /every 3h/);
  assert.ok(!lastMessage().includes('1234567890'), 'full PNR must not be echoed');
});

test('same PNR from two users costs one API call (cache)', async () => {
  await say(1, '/track 1234567890');
  await say(2, '/track 1234567890', T0 + 60_000);
  assert.equal(net.state.apiCalls.length, 1);
  assert.equal(subs().length, 2);
});

test('validation: bad PNR, bad interval, group chats, max PNRs', async () => {
  await say(1, '/track 123');
  assert.match(lastMessage(), /valid 10-digit/);
  await say(1, '/track 1234567890 5');
  assert.match(lastMessage(), /Hours must be one of/);
  assert.equal(subs().length, 0);

  const before = net.state.messages.length;
  await handleUpdate(tgUpdate(1, '/track 1234567890', 'group'), env, T0);
  assert.equal(net.state.messages.length, before, 'group chats are ignored');

  for (const p of ['1111111111', '2222222222', '3333333333']) await say(1, `/track ${p}`);
  await say(1, '/track 4444444444');
  assert.match(lastMessage(), /up to 3 PNRs/);
  assert.equal(subs().length, 3);
});

test('invalid / flushed PNR is not tracked', async () => {
  net.state.apiDefault = { body: { success: false, message: 'FLUSHED PNR' } };
  await say(1, '/track 1234567890');
  assert.match(lastMessage(), /flushed/);
  assert.equal(subs().length, 0);
});

test('per-chat lookup limit protects the shared quota', async () => {
  env.LOOKUPS_PER_CHAT_PER_HOUR = '2';
  await say(1, '/track 1111111111');
  await say(1, '/track 2222222222');
  await say(1, '/track 3333333333');
  assert.match(lastMessage(), /lot of lookups/);
  assert.equal(net.state.apiCalls.length, 2);
});

test('monthly budget stops new API calls', async () => {
  env.MONTHLY_API_LIMIT = '1';
  await say(1, '/track 1111111111');
  await say(2, '/track 2222222222');
  assert.match(lastMessage(), /data limit/);
  assert.equal(net.state.apiCalls.length, 1);
});

test('/stop, /stop all, /interval, /list', async () => {
  await say(1, '/track 1111111111');
  await say(1, '/track 2222222222');
  await say(1, '/interval 1111111111 6');
  assert.equal(subs().find((s) => s.pnr === '1111111111').interval_hours, 6);
  await say(1, '/list');
  assert.match(lastMessage(), /every 6h/);
  await say(1, '/stop 1111111111');
  assert.equal(subs().length, 1);
  await say(1, '/stop all');
  assert.equal(subs().length, 0);
});

test('cron: respects each interval and notifies only on change', async () => {
  await say(1, '/track 1234567890 1'); // hourly
  await say(2, '/track 1234567890 6'); // every 6h
  const sentBefore = net.state.messages.length;

  // +1h, nothing changed -> no messages, but user 1 (hourly) was re-checked
  await runCron(env, T0 + HOUR);
  assert.equal(net.state.messages.length, sentBefore);
  const row = (chat) => subs().find((s) => s.chat_id === String(chat));
  assert.equal(row(1).last_checked_at, T0 + HOUR);
  assert.equal(row(2).last_checked_at, T0, 'six-hour user is not due yet');

  // +2h, RAC -> CNF with chart: user 1 gets the change + final message and is removed
  net.state.apiDefault = { body: pnrPayload({ current: 'CNF/B2/41', coach: 'B2', berth: 41, chart: 'Chart Prepared' }) };
  await runCron(env, T0 + 2 * HOUR + 10 * 60_000);
  const sent = net.state.messages.slice(sentBefore);
  assert.equal(sent.length, 1, 'only the due user is messaged');
  assert.equal(sent[0].chat_id, '1');
  assert.match(sent[0].text, /confirmed/i);
  assert.equal(subs().filter((s) => s.chat_id === '1').length, 0);
});

test('cron: sends a status-change alert and keeps tracking WL/RAC', async () => {
  await say(1, '/track 1234567890 1');
  net.state.apiDefault = { body: pnrPayload({ current: 'RAC/12', coach: '', berth: 12 }) };
  await runCron(env, T0 + HOUR);
  assert.match(lastMessage(), /Status update/);
  assert.match(lastMessage(), /RAC\/41 → <b>RAC\/12<\/b>/);
  assert.equal(subs().length, 1);
});

test('cron: one API call per PNR no matter how many users', async () => {
  for (const chat of [1, 2, 3]) await say(chat, '/track 1234567890 1');
  const calls = net.state.apiCalls.length;
  net.state.apiDefault = { body: pnrPayload({ current: 'RAC/5', berth: 5 }) };
  await runCron(env, T0 + HOUR);
  assert.equal(net.state.apiCalls.length, calls + 1);
  assert.equal(net.state.messages.filter((m) => /Status update/.test(m.text)).length, 3);
});

test('cron: flushed PNR is announced and deleted; temporary API errors keep it', async () => {
  await say(1, '/track 1234567890 1');
  net.state.apiDefault = { status: 503, body: {} };
  await runCron(env, T0 + HOUR);
  assert.equal(subs().length, 1, '5xx leaves the subscription alone');

  net.state.apiDefault = { body: { success: false, message: 'FLUSHED PNR' } };
  await runCron(env, T0 + 2 * HOUR);
  assert.match(lastMessage(), /flushed/);
  assert.equal(subs().length, 0);
});

test('cron: stops calling the API when the monthly budget is used up', async () => {
  env.MONTHLY_API_LIMIT = '3';
  for (const p of ['1111111111', '2222222222', '3333333333']) await say(1, `/track ${p} 1`).catch(() => {});
  env.MAX_PNRS_PER_CHAT = '10';
  for (const p of ['1111111111', '2222222222', '3333333333']) await say(2, `/track ${p} 1`);
  const before = net.state.apiCalls.length;
  await runCron(env, T0 + HOUR);
  assert.equal(net.state.apiCalls.length, before, 'no new calls past the limit');
});

test('cron: user who blocked the bot is removed', async () => {
  await say(1, '/track 1234567890 1');
  net.state.apiDefault = { body: pnrPayload({ current: 'RAC/5', berth: 5 }) };
  net.state.telegramStatus = () => 403;
  await runCron(env, T0 + HOUR);
  assert.equal(subs().length, 0);
});

test('cron: expired journeys are purged', async () => {
  await say(1, '/track 1234567890 12');
  await runCron(env, Date.UTC(2026, 11, 10, 8, 0)); // a day after the journey
  assert.equal(subs().length, 0);
});

test('webhook requires the secret header', async () => {
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  const body = JSON.stringify(tgUpdate(9, '/help'));
  const bad = await worker.fetch(new Request('https://x.test/telegram', { method: 'POST', body }), env, ctx);
  assert.equal(bad.status, 403);
  const good = await worker.fetch(
    new Request('https://x.test/telegram', { method: 'POST', body, headers: { 'x-telegram-bot-api-secret-token': 'secret' } }),
    env,
    ctx,
  );
  assert.equal(good.status, 200);
  await Promise.all(waits);
  assert.match(lastMessage(), /Realtime PNR Tracker/);
});

// ---------- provider chain: irctc.dev first, RapidAPI as backup ----------
import { devPayload } from './helpers.js';

const usageRow = (key) => env.DB.sqlite.prepare('SELECT * FROM api_usage WHERE month = ?').get(key);

test('provider chain: irctc.dev is used first and RapidAPI is untouched', async () => {
  env.IRCTCDEV_KEY = 'dev-key';
  net.state.devDefault = { body: devPayload({ raw: 'RAC/31' }) };
  await say(1, '/track 1234567890');
  assert.equal(net.state.devCalls.length, 1);
  assert.equal(net.state.apiCalls.length, 0);
  assert.match(lastMessage(), /RAC\/31/);
  assert.equal(usageRow('irctcdev-total').calls, 1);
});

test('provider chain: falls back to RapidAPI when irctc.dev is down', async () => {
  env.IRCTCDEV_KEY = 'dev-key';
  net.state.devDefault = { status: 503, body: {} };
  await say(1, '/track 1234567890');
  assert.equal(net.state.devCalls.length, 1);
  assert.equal(net.state.apiCalls.length, 1);
  assert.match(lastMessage(), /RAC\/41/);
});

test('provider chain: falls back when irctc.dev rejects the key or is out of credits', async () => {
  env.IRCTCDEV_KEY = 'dev-key';
  net.state.devQueue = [{ status: 401, body: {} }, { status: 402, body: {} }];
  await say(1, '/track 1111111111');
  await say(2, '/track 2222222222');
  assert.equal(net.state.apiCalls.length, 2);
  assert.equal(subs().length, 2);
});

test('provider chain: a definitive answer (flushed) does not spend the second quota', async () => {
  env.IRCTCDEV_KEY = 'dev-key';
  net.state.devDefault = { status: 200, body: { success: false, message: 'Flushed PNR' } };
  await say(1, '/track 1234567890');
  assert.match(lastMessage(), /flushed/);
  assert.equal(net.state.apiCalls.length, 0);
});

test('provider chain: irctc.dev credit budget is enforced, then RapidAPI takes over', async () => {
  env.IRCTCDEV_KEY = 'dev-key';
  env.IRCTCDEV_CREDIT_LIMIT = '2';
  net.state.devDefault = { body: devPayload() };
  env.MAX_PNRS_PER_CHAT = '10';
  for (const p of ['1111111111', '2222222222', '3333333333']) await say(1, `/track ${p}`);
  assert.equal(net.state.devCalls.length, 2, 'stops at the credit limit');
  assert.equal(net.state.apiCalls.length, 1, 'third lookup went to RapidAPI');
});

test('provider chain: credits per call is configurable', async () => {
  env.IRCTCDEV_KEY = 'dev-key';
  env.IRCTCDEV_CREDITS_PER_CALL = '5';
  net.state.devDefault = { body: devPayload() };
  await say(1, '/track 1234567890');
  assert.equal(usageRow('irctcdev-total').calls, 5);
});

test('cron with irctc.dev: no false alert when the source gives the same ticket', async () => {
  env.IRCTCDEV_KEY = 'dev-key';
  net.state.devDefault = { body: devPayload({ raw: 'RAC/31' }) };
  await say(1, '/track 1234567890 1');
  const sentBefore = net.state.messages.length;
  await runCron(env, T0 + HOUR);
  assert.equal(net.state.messages.length, sentBefore);
  net.state.devDefault = { body: devPayload({ raw: 'RAC/20', seat: '20' }) };
  await runCron(env, T0 + 2 * HOUR);
  assert.match(lastMessage(), /RAC\/31 → <b>RAC\/20<\/b>/);
});

test('switching source mid-tracking does not trigger a false alert', async () => {
  await say(1, '/track 1234567890 1'); // tracked via RapidAPI: "Chart Not Prepared"
  env.IRCTCDEV_KEY = 'dev-key';
  net.state.devDefault = { body: devPayload({ raw: 'RAC/41', seat: '41' }) };
  const sentBefore = net.state.messages.length;
  await runCron(env, T0 + HOUR);
  assert.equal(net.state.devCalls.length, 1);
  assert.equal(net.state.messages.length, sentBefore, 'same ticket from a different source = no alert');
});
