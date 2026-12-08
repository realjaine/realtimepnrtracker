// Telegram command handling.
import {
  cacheGet,
  consumeLookup,
  getSub,
  getUsage,
  hourKey,
  listSubs,
  num,
  removeAllForChat,
  removeSub,
  setInterval_,
  upsertSub,
} from './db.js';
import { HELP_TEXT, PRIVACY_TEXT, escapeHtml, formatIst, maskPnr, statusMessage } from './format.js';
import { isValidPnr, stopReason } from './pnr.js';
import { lookupPnr } from './status.js';
import { sendMessage } from './telegram.js';

export const ALLOWED_INTERVALS = [1, 2, 3, 6, 12];
const DEFAULT_INTERVAL = 3;
const CACHE_MS = 15 * 60 * 1000;

export function parseCommand(text) {
  const parts = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { cmd: null, args: [] };
  if (!parts[0].startsWith('/')) {
    // A bare 10-digit number means "track this".
    return isValidPnr(parts[0]) ? { cmd: 'track', args: parts } : { cmd: null, args: parts };
  }
  const cmd = parts[0].slice(1).split('@')[0].toLowerCase();
  return { cmd, args: parts.slice(1) };
}

const reasonText = {
  invalid: "That PNR isn't valid. Please check the 10 digits and try again.",
  flushed: 'That PNR has been flushed (the journey is over), so there is nothing to track.',
  not_generated: "That PNR hasn't been generated yet or can't be found. Double-check the number.",
  unavailable: 'The railway data source is not responding right now. Please try again in a few minutes.',
  budget:
    "I've hit my free data limit for now, so I can't look up new PNRs at the moment. Tracking of existing PNRs resumes automatically; please try again later.",
  config: 'Something is wrong on my side (data source access). Please try again later.',
};

async function reply(env, chatId, html) {
  await sendMessage(env, chatId, html);
}

// Looks a PNR up for a chat, honoring cache, per-chat limit and the monthly budget.
async function lookupForChat(env, chatId, pnr, now) {
  const db = env.DB;
  const cached = await cacheGet(db, pnr);
  const fresh = cached && now - cached.fetched_at <= CACHE_MS;
  if (!fresh) {
    const limit = num(env.LOOKUPS_PER_CHAT_PER_HOUR, 5);
    const allowed = await consumeLookup(db, chatId, hourKey(now), limit);
    if (!allowed) {
      return {
        ok: false,
        text: `You've done a lot of lookups in the last hour (limit ${limit}). Please try again a bit later. Tracked PNRs are still checked automatically.`,
      };
    }
  }
  const usage = await getUsage(db, now);
  const { result, statements } = await lookupPnr(env, pnr, { now, maxAgeMs: CACHE_MS, usage, cached });
  if (statements.length) await db.batch(statements);
  if (!result.ok) return { ok: false, text: reasonText[result.reason] ?? reasonText.unavailable };
  return { ok: true, snapshot: result.snapshot, fetchedAt: result.fetchedAt };
}

async function cmdTrack(env, chatId, args, now) {
  const pnr = args[0];
  if (!isValidPnr(pnr)) {
    return reply(env, chatId, 'Send a valid 10-digit PNR, for example: <code>/track 1234567890</code>');
  }
  let hours = DEFAULT_INTERVAL;
  if (args[1] !== undefined) {
    hours = parseInt(args[1], 10);
    if (!ALLOWED_INTERVALS.includes(hours)) {
      return reply(env, chatId, `Hours must be one of ${ALLOWED_INTERVALS.join(', ')}. Example: <code>/track ${pnr} 6</code>`);
    }
  }

  const existing = await getSub(env.DB, chatId, pnr);
  if (!existing) {
    const max = num(env.MAX_PNRS_PER_CHAT, 3);
    const subs = await listSubs(env.DB, chatId);
    if (subs.length >= max) {
      return reply(env, chatId, `You can track up to ${max} PNRs at a time. Use /stop to remove one first.`);
    }
  }

  const found = await lookupForChat(env, chatId, pnr, now);
  if (!found.ok) return reply(env, chatId, escapeHtml(found.text));

  const stop = stopReason(found.snapshot, now);
  if (stop) {
    const why =
      stop === 'confirmed'
        ? 'This ticket is already confirmed with the chart prepared, so there is nothing left to track.'
        : stop === 'cancelled'
          ? 'This ticket shows as cancelled, so there is nothing to track.'
          : 'The journey date has already passed, so there is nothing to track.';
    return reply(env, chatId, `${statusMessage(found.snapshot, pnr, { checkedAt: found.fetchedAt })}\n\n${why}`);
  }

  await upsertSub(env.DB, { chatId, pnr, intervalHours: hours, now, snapshot: found.snapshot });
  return reply(env, chatId, statusMessage(found.snapshot, pnr, { checkedAt: found.fetchedAt, intervalHours: hours }));
}

async function cmdStatus(env, chatId, args, now) {
  const pnr = args[0];
  if (!isValidPnr(pnr)) return reply(env, chatId, 'Usage: <code>/status 1234567890</code>');
  const sub = await getSub(env.DB, chatId, pnr);
  if (!sub) return reply(env, chatId, `You're not tracking that PNR. Start with <code>/track ${pnr}</code>.`);
  const found = await lookupForChat(env, chatId, pnr, now);
  if (!found.ok) return reply(env, chatId, escapeHtml(found.text));
  return reply(env, chatId, statusMessage(found.snapshot, pnr, { checkedAt: found.fetchedAt }));
}

async function cmdList(env, chatId) {
  const subs = await listSubs(env.DB, chatId);
  if (subs.length === 0) return reply(env, chatId, "You're not tracking any PNR yet. Send me a 10-digit PNR to start.");
  const lines = ['<b>Your tracked PNRs</b>', ''];
  for (const s of subs) {
    let snap = null;
    try {
      snap = s.last_snapshot ? JSON.parse(s.last_snapshot) : null;
    } catch {
      snap = null;
    }
    const train = snap ? [snap.trainNumber, snap.trainName].filter(Boolean).join(' ') : 'Train';
    const statuses = snap ? snap.passengers.map((p) => `P${p.n} ${p.current || '?'}`).join(', ') : 'no status yet';
    lines.push(
      `${maskPnr(s.pnr)} · ${escapeHtml(train)}\n   ${escapeHtml(statuses)} · every ${s.interval_hours}h` +
        (s.journey_at ? ` · travels ${formatIst(s.journey_at)}` : ''),
    );
  }
  lines.push('', 'To stop or change one, use its full PNR: /stop or /interval.');
  return reply(env, chatId, lines.join('\n'));
}

async function cmdStop(env, chatId, args) {
  if (args[0] && args[0].toLowerCase() === 'all') {
    const n = await removeAllForChat(env.DB, chatId);
    return reply(env, chatId, n ? `Stopped tracking ${n} PNR${n > 1 ? 's' : ''} and deleted them.` : "You weren't tracking anything.");
  }
  if (!isValidPnr(args[0])) return reply(env, chatId, 'Usage: <code>/stop 1234567890</code> or <code>/stop all</code>');
  const removed = await removeSub(env.DB, chatId, args[0]);
  return reply(env, chatId, removed ? `Stopped tracking ${maskPnr(args[0])} and deleted it.` : "You aren't tracking that PNR.");
}

async function cmdInterval(env, chatId, args) {
  const hours = parseInt(args[1], 10);
  if (!isValidPnr(args[0]) || !ALLOWED_INTERVALS.includes(hours)) {
    return reply(env, chatId, `Usage: <code>/interval 1234567890 6</code>\nHours must be one of ${ALLOWED_INTERVALS.join(', ')}.`);
  }
  const ok = await setInterval_(env.DB, chatId, args[0], hours);
  return reply(env, chatId, ok ? `Okay, I'll check ${maskPnr(args[0])} every ${hours}h.` : "You aren't tracking that PNR.");
}

export async function handleUpdate(update, env, now = Date.now()) {
  const msg = update?.message;
  if (!msg || typeof msg.text !== 'string') return;
  if (msg.chat?.type !== 'private') return; // PNRs are personal: private chats only
  const chatId = String(msg.chat.id);
  const { cmd, args } = parseCommand(msg.text);

  switch (cmd) {
    case 'start':
    case 'help':
      return reply(env, chatId, HELP_TEXT);
    case 'privacy':
      return reply(env, chatId, PRIVACY_TEXT);
    case 'track':
      return cmdTrack(env, chatId, args, now);
    case 'status':
      return cmdStatus(env, chatId, args, now);
    case 'list':
      return cmdList(env, chatId);
    case 'stop':
      return cmdStop(env, chatId, args);
    case 'interval':
      return cmdInterval(env, chatId, args);
    default:
      return reply(env, chatId, 'I didn\'t get that. Send a 10-digit PNR to start tracking, or /help for commands.');
  }
}
